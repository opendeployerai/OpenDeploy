/**
 * Feature: org-metadata-cache, Property 12: Deployed objects are marked stale
 *
 * For any list of deployed component ids, `deployedObjectNames` returns
 * exactly the distinct object names of `CustomObject` components and the
 * parent object names of `CustomField`, `ValidationRule`, `RecordType`,
 * `FieldSet`, and `ListView` components, and nothing else. After a
 * successful deployment, exactly the target's Change_Listing, Object_List,
 * and the describes of those objects are stale; everything else is untouched.
 *
 * **Validates: Requirements 9.2**
 */
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { createJobMonitor } from '../deployments/job-monitor'
import {
  createStorageCancellationStore,
  formatSampleJobId,
  SAMPLE_RUN_DURATION_MS,
  SampleOrgGateway,
} from '../salesforce/sample-gateway'
import { createStagingProject, stagingRoot } from '../salesforce/staging'
import type { OrgDetailKind, SelectedChange } from '../storage'
import { MemoryStorage } from '../storage/memory'
import { deployedObjectNames, OBJECT_CHILD_TYPES } from './deployed-objects'
import { createOrgDetailService } from './service'

const OBJECTS = ['Account', 'Contact', 'Invoice__c', 'ns__Order__c', 'Case'] as const
const OTHER_TYPES = ['ApexClass', 'Layout', 'CustomTab', 'CustomMetadata', 'Flow', 'PermissionSet'] as const
const INVALID_IDS = ['', 'not an id', ':Account', 'CustomObject:', 'CustomObject:-Account', 'CustomField:Account Tier__c', 'Custom Object:Account']

/** One generated component id together with the object name the model expects from it (or null). */
type Item = { id: string; expected: string | null }

const childName = fc.stringMatching(/^[A-Za-z][A-Za-z0-9_]{0,8}$/)
const objectName = fc.constantFrom(...OBJECTS)

const item: fc.Arbitrary<Item> = fc.oneof(
  objectName.map((name) => ({ id: `CustomObject:${name}`, expected: name })),
  fc
    .tuple(fc.constantFrom(...OBJECT_CHILD_TYPES), objectName, childName)
    .map(([type, parent, child]) => ({ id: `${type}:${parent}.${child}`, expected: parent })),
  // A child type whose name has no parent part.
  fc.tuple(fc.constantFrom(...OBJECT_CHILD_TYPES), childName).map(([type, name]) => ({ id: `${type}:${name}`, expected: null })),
  // Other metadata types, including ones whose full name looks like `X.Y`.
  fc
    .tuple(fc.constantFrom(...OTHER_TYPES), objectName, fc.option(childName, { nil: undefined }))
    .map(([type, name, child]) => ({ id: child ? `${type}:${name}.${child}` : `${type}:${name}`, expected: null })),
  fc.constantFrom(...INVALID_IDS).map((id) => ({ id, expected: null })),
)

/** Distinct expected names in first-seen order. */
function model(items: readonly Item[]): string[] {
  const names: string[] = []
  for (const { expected } of items) if (expected !== null && !names.includes(expected)) names.push(expected)
  return names
}

describe('Property 12: deployedObjectNames matches the model', () => {
  it('returns exactly the distinct deployed object names in first-seen order', () => {
    fc.assert(
      fc.property(fc.array(item, { maxLength: 20 }), (items) => {
        expect(deployedObjectNames(items.map((entry) => entry.id))).toEqual(model(items))
      }),
      { numRuns: 200 },
    )
  })
})

describe('Property 12: a successful deployment marks exactly the right stored details stale', () => {
  let dataDir: string
  beforeAll(async () => {
    dataDir = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-p12-'))
  })
  afterAll(async () => {
    await rm(dataDir, { recursive: true, force: true })
  })

  it("stales the target's listing, object list, and deployed describes only", async () => {
    // Only ids that can be stored as a selected change (`Type:Name`, valid).
    const validItem = item.filter((entry) => !INVALID_IDS.includes(entry.id))
    await fc.assert(
      fc.asyncProperty(fc.array(validItem, { minLength: 1, maxLength: 12 }), async (items) => {
        let clockMs = Date.parse('2026-05-04T12:00:00.000Z')
        const readAt = '2026-05-04T11:59:00.000Z'
        const storage = new MemoryStorage({ now: () => new Date(clockMs) })
        const gateway = new SampleOrgGateway({ now: () => clockMs, cancellations: createStorageCancellationStore(() => storage) })
        const env = (alias: string) =>
          storage.environments.create({ username: `${alias}@opendeploy.sample`, alias, label: alias, orgType: 'sandbox', instanceUrl: null, mode: 'sample' })
        const source = await env('sample-dev')
        const target = await env('sample-qa')

        const rows: [OrgDetailKind, string, string][] = []
        for (const scope of [target.username, source.username]) {
          for (const [kind, key] of [['change_listing', '7'], ['change_listing', '30'], ['object_list', ''], ...OBJECTS.map((o) => ['object_describe', o])] as [OrgDetailKind, string][]) {
            rows.push([kind, scope, key])
            await storage.orgDetails.put({ mode: 'sample', kind, scope, key, payload: '[]', readAt, staleAt: null })
          }
        }

        const deployment = await storage.deployments.create({
          mode: 'sample',
          name: 'Release',
          sourceEnvId: source.id,
          targetEnvId: target.id,
          sourceUsername: source.username,
          targetUsername: target.username,
          sourceLabel: source.label,
          targetLabel: target.label,
          targetOrgType: target.orgType,
          selectionHash: 'hash',
        })
        await createStagingProject(stagingRoot(dataDir), deployment.id)
        const changes: SelectedChange[] = [...new Set(items.map((entry) => entry.id))].map((id) => {
          const separator = id.indexOf(':')
          return { id, type: id.slice(0, separator), name: id.slice(separator + 1), modifiedBy: 'Ada', lastModified: readAt, kind: 'changed' }
        })
        await storage.deployments.saveSelection(deployment.id, changes, 'hash')
        await storage.deployments.queue(deployment.id)
        await storage.deployments.markRunning(deployment.id, new Date(clockMs).toISOString())
        const jobId = formatSampleJobId({ kind: 'deploy', startedAt: clockMs, components: changes.length, tests: 0 }, 'abcdef01')
        await storage.deployments.recordJob(deployment.id, 'deploy', jobId)

        clockMs += SAMPLE_RUN_DURATION_MS
        const orgDetails = createOrgDetailService({ store: storage.orgDetails, mode: () => 'sample', now: () => new Date(clockMs) })
        await createJobMonitor({
          storage: () => storage,
          gateway: async () => gateway,
          now: () => clockMs,
          dataDir: () => dataDir,
          log: () => undefined,
          orgDetails: () => orgDetails,
        }).tick()
        expect((await storage.deployments.get(deployment.id))?.status).toBe('succeeded')

        const deployed = new Set(model(items))
        for (const [kind, scope, key] of rows) {
          const staleAt = (await storage.orgDetails.get('sample', kind, scope, key))?.staleAt ?? null
          const shouldBeStale =
            scope === target.username && (kind !== 'object_describe' || deployed.has(key))
          if (shouldBeStale) expect(staleAt, `${kind} ${scope} ${key}`).not.toBeNull()
          else expect(staleAt, `${kind} ${scope} ${key}`).toBeNull()
        }
      }),
      { numRuns: 100 },
    )
  }, 120_000)
})
