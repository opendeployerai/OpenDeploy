// Feature: mcp-server, Property 54: `validate_deployment` uses the test level the run gate rules select
//
// For any target org type and any requested test level (or none), the
// validation is started with RunLocalTests for a production target and
// otherwise with the requested level, defaulting to NoTestRun.
//
// **Validates: Requirements 11.7**

import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { listChanges, resolveSelection } from '@/lib/changes/finder'
import { setOrgDetailServiceForTests } from '@/lib/org-details/service'
import { resetConfigForTests } from '@/lib/config'
import { selectTestLevel } from '@/lib/deployments/run-gate'
import { createDeploymentService, type DeploymentService } from '@/lib/deployments/service'
import { createOrgRegistry } from '@/lib/environments/registry'
import { setOrgGatewayForTests } from '@/lib/salesforce'
import { createMemoryCancellationStore, SampleOrgGateway } from '@/lib/salesforce/sample-gateway'
import { resetStorageForTests, setStorageForTests } from '@/lib/storage'
import { MemoryStorage } from '@/lib/storage/memory'
import type { OrgType, TestLevel } from '@/lib/storage/types'
import type { AgentAccessLevel } from '../access/levels'
import { createAgentJobService } from '../jobs/service'
import { type DispatchDeps, type DispatchExtra, dispatch, type ToolCallResult } from '../pipeline'
import { createSessionLimiter } from '../rate-limit'
import type { McpServices } from '../services'
import type { ElicitationPort } from '../tool'
import { clearComparisonsForTests } from './comparison-store'
import { createDeployment, selectChanges, validateDeployment } from './deployments'

const START = Date.parse('2026-12-07T12:00:00Z')
const ORG_TYPES: readonly OrgType[] = ['production', 'sandbox', 'scratch']
const TEST_LEVELS: readonly TestLevel[] = ['NoTestRun', 'RunLocalTests', 'RunAllTestsInOrg']
const noElicit: ElicitationPort = { supported: false, request: () => Promise.reject(new Error('no elicitation')) }

/** The oracle: the run gate rule written out (R11.7, R9.4). */
const expectedLevel = (orgType: OrgType, requested: TestLevel | undefined): TestLevel =>
  orgType === 'production' ? 'RunLocalTests' : (requested ?? 'NoTestRun')

/** Access levels on the target that allow validate_deployment: org-prod-validate needs full-with-approval. */
const allowedLevels = (orgType: OrgType): AgentAccessLevel[] =>
  orgType === 'production' ? ['full-with-approval'] : ['non-production', 'full-with-approval']

let storage: MemoryStorage
let clock: number
let dataDir: string
let extra: DispatchExtra
let deps: DispatchDeps
let changeIds: string[]
let validateCalls: { id: string; testLevel: TestLevel | undefined }[]
const savedEnv = { source: process.env.OPENDEPLOY_ORG_SOURCE, dataDir: process.env.OPENDEPLOY_DATA_DIR }

const call = (tool: Parameters<typeof dispatch>[0], args: unknown) => dispatch(tool, args, extra, deps)

function value<T>(result: ToolCallResult): T {
  expect(result.isError, JSON.stringify(result.structuredContent)).toBeUndefined()
  return result.structuredContent as T
}

beforeEach(async () => {
  clock = START
  setOrgDetailServiceForTests()
  clearComparisonsForTests()
  dataDir = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-mcp-validate-level-'))
  process.env.OPENDEPLOY_ORG_SOURCE = 'sample'
  process.env.OPENDEPLOY_DATA_DIR = dataDir
  resetConfigForTests()

  storage = new MemoryStorage({ now: () => new Date(clock) })
  setStorageForTests(storage)
  await storage.agentSettings.set({ enabled: true })
  const gateway = new SampleOrgGateway({ now: () => clock, cancellations: createMemoryCancellationStore() })
  setOrgGatewayForTests(gateway)

  const dev = await storage.environments.create({
    username: 'sample-dev@opendeploy.sample',
    alias: 'sample-dev',
    label: 'Dev',
    orgType: 'sandbox',
    instanceUrl: null,
    mode: 'sample',
  })
  await storage.accessLevels.set('environment', dev.id, 'full-with-approval')

  const registry = createOrgRegistry({ storage: () => storage, gateway: async () => gateway, mode: () => 'sample', now: () => clock })
  const service: DeploymentService = createDeploymentService({
    storage: () => storage,
    gateway: async () => gateway,
    registry: () => registry,
    mode: () => 'sample',
    now: () => new Date(clock),
    dataDir: () => dataDir,
  })
  // Record every test level the tool hands to the deployment service, then run the real validate.
  validateCalls = []
  const spied: DeploymentService = {
    ...service,
    validate: (id, options) => {
      validateCalls.push({ id, testLevel: options?.testLevel })
      return service.validate(id, options)
    },
  }
  const jobs = createAgentJobService({
    storage: () => storage,
    mode: () => 'sample',
    now: () => clock,
    cancelDeployment: (id) => service.cancel(id),
    cancelValidation: (id) => service.cancelValidation(id),
  })
  const services = {
    storage,
    registry,
    finder: { listChanges, resolveSelection },
    deployments: spied,
    approvals: null,
    jobs,
    projects: null,
    stories: null,
    pipelines: null,
    promotions: null,
    clock: { now: () => new Date(clock) },
  } as unknown as McpServices

  const listing = await gateway.listChanges('sample-dev@opendeploy.sample', { windowDays: 30, now: new Date(clock) })
  changeIds = listing.changes.filter((c) => c.kind !== 'deleted').slice(0, 2).map((c) => c.id)

  extra = {
    session: {
      id: 'session-1',
      transport: 'stdio',
      client: { name: 'test-client', version: '1.0.0' },
      capabilities: undefined,
      limiter: createSessionLimiter({ now: () => clock }),
      elicit: noElicit,
    },
  }
  deps = {
    storage: () => storage,
    mode: () => 'sample',
    now: () => clock,
    services: () => services,
    serviceAvailable: () => true,
    settingsAddress: () => 'http://127.0.0.1:3000/settings/agent',
    outputCheck: 'throw',
    stderr: () => {},
  }
})

afterEach(async () => {
  setOrgGatewayForTests(null)
  resetStorageForTests()
  for (const [key, saved] of [['OPENDEPLOY_ORG_SOURCE', savedEnv.source], ['OPENDEPLOY_DATA_DIR', savedEnv.dataDir]] as const) {
    if (saved === undefined) delete process.env[key]
    else process.env[key] = saved
  }
  resetConfigForTests()
  await rm(dataDir, { recursive: true, force: true })
})

const requestedArb = fc.option(fc.constantFrom(...TEST_LEVELS), { nil: undefined })

describe('Property 54: validate_deployment uses the test level the run gate rules select', () => {
  it('selectTestLevel gives RunLocalTests for production, else the request, default NoTestRun', () => {
    fc.assert(
      fc.property(fc.constantFrom(...ORG_TYPES), requestedArb, (orgType, requested) => {
        expect(selectTestLevel(orgType, requested)).toBe(expectedLevel(orgType, requested))
      }),
      { numRuns: 200 },
    )
  })

  it('passes the selected level to the deployment service and stores it on the validation', async () => {
    let n = 0
    const scenario = fc
      .constantFrom(...ORG_TYPES)
      .chain((orgType) =>
        fc.record({
          orgType: fc.constant(orgType),
          level: fc.constantFrom(...allowedLevels(orgType)),
          requested: requestedArb,
          // A sample org the gateway knows; the saved org type is what the tool reads.
          org: fc.constantFrom('qa', 'uat', 'prod'),
        }),
      )

    await fc.assert(
      fc.asyncProperty(scenario, async ({ orgType, level, requested, org }) => {
        n += 1
        // Each run makes three mutating calls; step past the session's per-minute window.
        clock += 61_000
        const label = `Target${n}`
        const env = await storage.environments.create({
          username: `sample-${org}@opendeploy.sample`,
          alias: `sample-${org}`,
          label,
          orgType,
          instanceUrl: null,
          mode: 'sample',
        })
        await storage.accessLevels.set('environment', env.id, level)
        try {
          await checkOne(label, orgType, requested)
        } finally {
          // Frees the org's username for the next run (removed rows are not unique-checked).
          await storage.environments.remove(env.id)
        }
      }),
      { numRuns: 100 },
    )
  }, 120_000)
})

/** Drafts Dev → `label`, validates it with `requested`, and checks the level at every point it shows up. */
async function checkOne(label: string, orgType: OrgType, requested: TestLevel | undefined): Promise<void> {
  const created = value<{ deploymentId: string }>(await call(createDeployment, { name: `Dev to ${label}`, target: label, source: { environment: 'Dev' } }))
  const id = created.deploymentId
  value(await call(selectChanges, { deploymentId: id, changeIds }))

  const before = validateCalls.length
  const args = requested === undefined ? { deploymentId: id } : { deploymentId: id, testLevel: requested }
  const out = value<{ testLevel: TestLevel; kind: string }>(await call(validateDeployment, args))
  const expected = expectedLevel(orgType, requested)

  expect(out.kind).toBe('validation')
  expect(out.testLevel).toBe(expected)
  // The level reaches the deployment service's validate exactly once for this call.
  const made = validateCalls.slice(before)
  expect(made).toEqual([{ id, testLevel: expected }])
  expect((await storage.deployments.get(id))?.validation.testLevel).toBe(expected)
  // Production ignores the request entirely.
  if (orgType === 'production') expect(made[0].testLevel).toBe('RunLocalTests')
}
