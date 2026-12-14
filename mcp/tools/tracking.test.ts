// Basic tests for `get_tracking_status` (pipeline-project-ux-and-org-tracking R14.2, R14.3).
// The catalog-wide contract (fixture, schemas, README, snapshot) is in contract.test.ts.
import { beforeEach, describe, expect, it } from 'vitest'
import { createOrgRegistry } from '@/lib/environments/registry'
import type { TrackingStatus } from '@/lib/org-history/tracker'
import type { HistoryTracker } from '@/lib/salesforce/compare'
import { createMemoryCancellationStore, SampleOrgGateway } from '@/lib/salesforce/sample-gateway'
import { MemoryStorage } from '@/lib/storage/memory'
import type { OrgSync } from '@/lib/storage/types'
import type { AgentAccessLevel } from '../access/levels'
import { type DispatchDeps, type DispatchExtra, dispatch, type ToolCallResult } from '../pipeline'
import { createSessionLimiter } from '../rate-limit'
import type { McpServices } from '../services'
import type { ElicitationPort } from '../tool'
import { TOOL_CATALOG } from './index'
import { getTrackingStatus, toTrackingStatusOutput } from './tracking'

const START = Date.parse('2026-03-01T12:00:00Z')
const noElicit: ElicitationPort = { supported: false, request: () => Promise.reject(new Error('no elicitation')) }

function sync(over: Partial<OrgSync>): OrgSync {
  return {
    id: 's1',
    envId: 'env',
    kind: 'scheduled',
    status: 'succeeded',
    changedCount: 0,
    deletedCount: 0,
    unmappedSections: [],
    commitSha: null,
    errorMessage: null,
    ownerId: null,
    startedAt: '2026-03-01T11:00:00.000Z',
    finishedAt: '2026-03-01T11:00:05.000Z',
    ...over,
  }
}

function status(over: Partial<TrackingStatus> = {}): TrackingStatus {
  return {
    envId: 'env',
    enabled: true,
    intervalMinutes: 15,
    selection: { all: false, types: ['ApexClass', 'Flow'], components: ['CustomObject:Invoice__c'] },
    lastCheckAt: null,
    syncPoint: null,
    componentCount: 12,
    running: null,
    recentSyncs: [],
    ...over,
  }
}

describe('toTrackingStatusOutput', () => {
  it('summarizes the selection and reports no Sync before the first one', () => {
    expect(toTrackingStatusOutput('Dev', status())).toEqual({
      environment: 'Dev',
      enabled: true,
      selection: { all: false, types: ['ApexClass', 'Flow'], componentCount: 1 },
      trackedComponentCount: 12,
      syncing: false,
      lastSync: null,
    })
  })

  it('reports the newest finished Sync, skipping a running one, with changed and deleted counted', () => {
    const running = sync({ id: 's3', status: 'running', finishedAt: null, startedAt: '2026-03-01T11:30:00.000Z' })
    const out = toTrackingStatusOutput(
      'Dev',
      status({
        running,
        recentSyncs: [running, sync({ id: 's2', status: 'failed', finishedAt: '2026-03-01T11:20:00.000Z' }), sync({ id: 's1', changedCount: 3, deletedCount: 1 })],
      }),
    )
    expect(out.syncing).toBe(true)
    expect(out.lastSync).toEqual({ at: '2026-03-01T11:20:00.000Z', status: 'failed', changed: 0 })

    const done = toTrackingStatusOutput('Dev', status({ recentSyncs: [sync({ changedCount: 3, deletedCount: 1 })] }))
    expect(done.lastSync).toEqual({ at: '2026-03-01T11:00:05.000Z', status: 'succeeded', changed: 4 })
  })
})

describe('catalog', () => {
  it('registers get_tracking_status as a local read tool and no tool that changes tracking (R14.3)', () => {
    const tool = TOOL_CATALOG.find((t) => t.name === 'get_tracking_status')
    expect(tool).toBe(getTrackingStatus)
    expect(tool).toMatchObject({
      category: 'read',
      needs: [],
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    })
    const trackingWriters = TOOL_CATALOG.filter((t) => /track|histor|sync/i.test(t.name) && !t.annotations.readOnlyHint)
    expect(trackingWriters.map((t) => t.name)).toEqual([])
  })
})

describe('get_tracking_status', () => {
  let storage: MemoryStorage
  let extra: DispatchExtra
  let deps: DispatchDeps
  let devId: string
  let asked: string[]

  async function addEnv(label: string, username: string, level: AgentAccessLevel): Promise<string> {
    const env = await storage.environments.create({ username, alias: null, label, orgType: 'sandbox', instanceUrl: null, mode: 'sample' })
    await storage.accessLevels.set('environment', env.id, level)
    return env.id
  }

  function call(args: Record<string, unknown>): Promise<ToolCallResult> {
    return dispatch(getTrackingStatus, args, extra, deps)
  }

  beforeEach(async () => {
    storage = new MemoryStorage()
    await storage.agentSettings.set({ enabled: true })
    asked = []
    devId = await addEnv('Dev', 'sample-dev@opendeploy.sample', 'read-only')
    await addEnv('Hidden', 'sample-uat@opendeploy.sample', 'off')

    const tracker = {
      getStatus: async (envId: string) => {
        asked.push(envId)
        return status({ envId, recentSyncs: [sync({ envId, changedCount: 2 })] })
      },
    } as unknown as HistoryTracker
    const registry = createOrgRegistry({
      storage: () => storage,
      gateway: async () => new SampleOrgGateway({ now: () => START, cancellations: createMemoryCancellationStore() }),
      mode: () => 'sample',
      now: () => START,
    })
    const services = { storage, registry, orgTracker: async () => tracker } as unknown as McpServices

    extra = {
      session: {
        id: 'session-1',
        transport: 'stdio',
        client: { name: 'test-client', version: '1.0.0' },
        capabilities: undefined,
        limiter: createSessionLimiter({ now: () => START }),
        elicit: noElicit,
      },
    }
    deps = {
      storage: () => storage,
      mode: () => 'sample',
      now: () => START,
      services: () => services,
      serviceAvailable: () => true,
      settingsAddress: () => 'http://127.0.0.1:3000/settings/agent',
      outputCheck: 'throw',
      stderr: () => {},
    }
  })

  it('reads the status of a read-only Environment through the injected Org_Tracker (R14.2)', async () => {
    const result = await call({ environment: 'Dev' })
    expect(result.isError, JSON.stringify(result.structuredContent)).toBeUndefined()
    expect(result.structuredContent).toEqual({
      environment: 'Dev',
      enabled: true,
      selection: { all: false, types: ['ApexClass', 'Flow'], componentCount: 1 },
      trackedComponentCount: 12,
      syncing: false,
      lastSync: { at: '2026-03-01T11:00:05.000Z', status: 'succeeded', changed: 2 },
    })
    expect(asked).toEqual([devId])
    expect(result.content[0].text).toContain('Tracking is on for Dev')
  })

  it('answers an unknown or `off` Environment with not_found without reading the tracker', async () => {
    for (const environment of ['Nope', 'Hidden']) {
      const result = await call({ environment })
      expect(result.isError).toBe(true)
      expect((result.structuredContent as { errorCode: string }).errorCode).toBe('not_found')
    }
    expect(asked).toEqual([])
  })
})
