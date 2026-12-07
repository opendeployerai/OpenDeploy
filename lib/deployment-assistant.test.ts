import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { clearChangeCacheForTests } from './changes/finder'
import { createAssistantActions, type AssistantActions } from './deployment-assistant'
import { createDeploymentService, type DeploymentService } from './deployments/service'
import { createOrgRegistry } from './environments/registry'
import { setOrgGatewayForTests } from './salesforce'
import { REDACTED } from './salesforce/redact'
import { SampleOrgGateway } from './salesforce/sample-gateway'
import { resetStorageForTests, setStorageForTests, type Environment } from './storage'
import { MemoryStorage } from './storage/memory'

let clockMs: number
const now = () => new Date(clockMs)
let storage: MemoryStorage
let gateway: SampleOrgGateway
let dataDir: string
let registry: ReturnType<typeof createOrgRegistry>
let service: DeploymentService
let startCalls: string[]
let actions: AssistantActions

async function saveEnv(alias: string, label: string, orgType: Environment['orgType']) {
  return storage.environments.create({
    username: `${alias}@opendeploy.sample`,
    alias,
    label,
    orgType,
    instanceUrl: null,
    mode: 'sample',
  })
}

/** Narrows an action result that may be `{ error }` to its success shape, failing the test otherwise. */
function ok<T>(result: T | { error: string }): T {
  if (typeof result === 'object' && result !== null && 'error' in result) {
    throw new Error(`Unexpected error: ${String((result as { error: unknown }).error)}`)
  }
  return result as T
}

beforeEach(async () => {
  clockMs = Date.parse('2026-05-04T12:00:00.000Z')
  clearChangeCacheForTests()
  storage = new MemoryStorage({ now })
  setStorageForTests(storage)
  gateway = new SampleOrgGateway({ now: () => clockMs })
  setOrgGatewayForTests(gateway)
  dataDir = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-assistant-'))
  registry = createOrgRegistry({ storage: () => storage, gateway: async () => gateway, mode: () => 'sample', now: () => clockMs })
  service = createDeploymentService({
    storage: () => storage,
    gateway: async () => gateway,
    registry: () => registry,
    mode: () => 'sample',
    now,
    dataDir: () => dataDir,
  })
  startCalls = []
  const recordingService = {
    ...service,
    start: (id: string, options?: Parameters<DeploymentService['start']>[1]) => {
      startCalls.push(id)
      return service.start(id, options)
    },
  }
  actions = createAssistantActions({
    service: recordingService,
    registry,
    storage: () => storage,
    mode: () => 'sample',
  })
  await saveEnv('sample-dev', 'Dev', 'sandbox')
  await saveEnv('sample-qa', 'QA', 'sandbox')
  await saveEnv('sample-prod', 'Production', 'production')
})

afterEach(async () => {
  clearChangeCacheForTests()
  setOrgGatewayForTests(null)
  resetStorageForTests()
  await rm(dataDir, { recursive: true, force: true })
})

/** Creates a deployment through the assistant and selects the first two source changes. */
async function preparedDeployment(source: string, target: string) {
  const created = ok(await actions.createDeployment({ name: 'Release', source, target }))
  if (!('deployment' in created) || !created.deployment) throw new Error('No deployment was created.')
  const listed = ok(await actions.listChanges({ environment: source }))
  if (!('changes' in listed) || !listed.changes) throw new Error('No changes were listed.')
  const ids = listed.changes.filter((change) => change.kind !== 'deleted').slice(0, 2).map((change) => change.id)
  ok(await actions.selectChanges({ deploymentId: created.deployment.id, changeIds: ids }))
  return created.deployment.id
}

describe('environment labels (Req 13.2)', () => {
  it('resolves labels ignoring case and surrounding spaces', async () => {
    const created = ok(await actions.createDeployment({ name: 'Release', source: ' dev ', target: 'qa' }))
    expect(created).toMatchObject({ deployment: { source: 'Dev', target: 'QA', status: 'draft' } })
  })

  it('returns an error listing the valid labels for an unknown label', async () => {
    const result = await actions.createDeployment({ name: 'Release', source: 'Staging', target: 'QA' })
    expect(result).toEqual({
      error: 'No environment is labeled "Staging". Valid labels: Dev, QA, Production.',
      validLabels: ['Dev', 'QA', 'Production'],
    })
    expect(await storage.deployments.list({ mode: 'sample' })).toEqual([])

    const changes = await actions.listChanges({ environment: 'uat' })
    expect(changes).toMatchObject({ validLabels: ['Dev', 'QA', 'Production'] })
  })
})

describe('validateAndDeploy', () => {
  it('only validates a production target and asks the user to confirm on the review screen (Req 13.3)', async () => {
    const id = await preparedDeployment('Dev', 'production')

    const result = await actions.validateAndDeploy({ deploymentId: id })

    expect(result).toMatchObject({
      started: false,
      deployed: false,
      needsConfirmation: true,
      reviewUrl: `/deployments/${id}/review`,
      validationStatus: 'running',
    })
    expect(startCalls).toEqual([])
    const stored = await storage.deployments.get(id)
    expect(stored?.status).toBe('queued')
    expect(stored?.validation.status).toBe('running')
    expect(stored?.validation.jobId).not.toBeNull()
  })

  it('queues and starts a deployment to a non-production target', async () => {
    const id = await preparedDeployment('Dev', 'QA')

    const result = await actions.validateAndDeploy({ deploymentId: id })

    expect(result).toMatchObject({ started: true, deployment: { id, status: 'running' } })
    expect(startCalls).toEqual([id])
  })
})

describe('redaction (Req 12.6)', () => {
  it('removes session ids and SFDX auth URLs from tool results', async () => {
    const sessionId = `00D5g000004abcd!${'A'.repeat(48)}`
    const redacting = createAssistantActions({
      service,
      registry,
      storage: () => storage,
      mode: () => 'sample',
      finder: {
        listChanges: async () => ({
          tracking: true,
          fetchedAt: now().toISOString(),
          windowDays: 30,
          changes: [
            {
              id: 'ApexClass:Leaky',
              type: 'ApexClass',
              name: 'force://client:secret:token@example.my.salesforce.com',
              modifiedBy: sessionId,
              lastModified: now().toISOString(),
              kind: 'changed',
            },
          ],
        }),
      },
    })

    const result = JSON.stringify(await redacting.listChanges({ environment: 'Dev' }))
    expect(result).not.toContain(sessionId)
    expect(result).not.toContain('force://')
    expect(result).toContain(REDACTED)
  })
})
