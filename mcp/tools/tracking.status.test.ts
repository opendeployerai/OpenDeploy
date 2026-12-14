// `get_tracking_status` beyond the basic tests in tracking.test.ts
// (pipeline-project-ux-and-org-tracking R14.2, R14.3): every level from
// read-only up, the summaries for tracking off and "All supported metadata",
// mode isolation, a real Org_Tracker's status, and no tracking writer in the catalog.
import os from 'node:os'
import path from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { createOrgRegistry } from '@/lib/environments/registry'
import { createHistoryRepository } from '@/lib/org-history/repo'
import { createOrgTracker, type TrackingStatus } from '@/lib/org-history/tracker'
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
import { getTrackingStatus } from './tracking'

const START = Date.parse('2026-03-01T12:00:00Z')
const noElicit: ElicitationPort = { supported: false, request: () => Promise.reject(new Error('no elicitation')) }

type Out = {
  environment: string
  enabled: boolean
  selection: { all: boolean; types: string[]; componentCount: number }
  trackedComponentCount: number
  syncing: boolean
  lastSync: { at: string; status: string; changed: number } | null
}

let storage: MemoryStorage
let extra: DispatchExtra
let deps: DispatchDeps
let tracker: HistoryTracker
let statusFor: (envId: string) => TrackingStatus

function status(envId: string, over: Partial<TrackingStatus> = {}): TrackingStatus {
  return {
    envId,
    enabled: true,
    intervalMinutes: 15,
    selection: { all: false, types: ['ApexClass'], components: [] },
    lastCheckAt: null,
    syncPoint: null,
    componentCount: 0,
    running: null,
    recentSyncs: [],
    ...over,
  }
}

async function addEnv(label: string, level: AgentAccessLevel, mode: 'sample' | 'cli' = 'sample'): Promise<string> {
  const env = await storage.environments.create({
    username: `${label.toLowerCase()}@opendeploy.sample`,
    alias: null,
    label,
    orgType: 'sandbox',
    instanceUrl: null,
    mode,
  })
  await storage.accessLevels.set('environment', env.id, level)
  return env.id
}

const call = (args: Record<string, unknown>): Promise<ToolCallResult> => dispatch(getTrackingStatus, args, extra, deps)

function value(result: ToolCallResult): Out {
  expect(result.isError, JSON.stringify(result.structuredContent)).toBeUndefined()
  return result.structuredContent as Out
}

beforeEach(async () => {
  storage = new MemoryStorage({ now: () => new Date(START) })
  await storage.agentSettings.set({ enabled: true })
  statusFor = (envId) => status(envId)
  tracker = { getStatus: async (envId: string) => statusFor(envId) } as unknown as HistoryTracker
  const registry = createOrgRegistry({
    storage: () => storage,
    gateway: async () => new SampleOrgGateway({ now: () => START, cancellations: createMemoryCancellationStore() }),
    mode: () => 'sample',
    now: () => START,
  })
  const services = {
    storage,
    registry,
    get orgTracker() {
      return async () => tracker
    },
  } as unknown as McpServices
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

describe('get_tracking_status access (R14.2)', () => {
  it('answers at read-only and every higher level', async () => {
    for (const level of ['read-only', 'non-production', 'full-with-approval'] as const) {
      await addEnv(`Env-${level}`, level)
      expect(value(await call({ environment: `Env-${level}` })).environment).toBe(`Env-${level}`)
    }
  })

  it('does not see an Environment of the other Org_Data_Source mode', async () => {
    await addEnv('Real', 'read-only', 'cli')
    const result = await call({ environment: 'Real' })
    expect(result.isError).toBe(true)
    expect((result.structuredContent as { errorCode: string }).errorCode).toBe('not_found')
  })

  it('rejects input without an environment', async () => {
    const result = await call({})
    expect(result.isError).toBe(true)
    expect((result.structuredContent as { errorCode: string }).errorCode).toBe('invalid_input')
  })
})

describe('get_tracking_status summaries', () => {
  it('reports tracking off and tells the agent comparisons retrieve live', async () => {
    const id = await addEnv('Dev', 'read-only')
    statusFor = () => status(id, { enabled: false, componentCount: 4 })
    const result = await call({ environment: 'Dev' })
    expect(value(result)).toMatchObject({ enabled: false, trackedComponentCount: 4, lastSync: null })
    expect(result.content[0].text).toContain('Tracking is off for Dev')
    expect(result.content[0].text).toContain('comparisons retrieve live')
  })

  it('summarizes "All supported metadata" and a running Sync', async () => {
    const id = await addEnv('Dev', 'read-only')
    const running = {
      id: 's1',
      envId: id,
      kind: 'manual',
      status: 'running',
      changedCount: 0,
      deletedCount: 0,
      unmappedSections: [],
      commitSha: null,
      errorMessage: null,
      ownerId: null,
      startedAt: '2026-03-01T11:59:00.000Z',
      finishedAt: null,
    } satisfies OrgSync
    statusFor = () =>
      status(id, { selection: { all: true, types: [], components: [] }, componentCount: 1, running, recentSyncs: [running] })
    const result = await call({ environment: 'Dev' })
    expect(value(result)).toMatchObject({ selection: { all: true, types: [], componentCount: 0 }, syncing: true, lastSync: null })
    const text = result.content[0].text
    expect(text).toContain('Tracking is on for Dev (all types); no Sync has finished yet; a Sync is running')
    expect(text).toContain('1 component in history.')
  })
})

describe('get_tracking_status with a real Org_Tracker', () => {
  it('reports the settings the Local_User saved, before any Sync', async () => {
    const id = await addEnv('Dev', 'read-only')
    // Tracking stays off, so no Sync starts and the repository is never created.
    const real = createOrgTracker({
      storage,
      gateway: new SampleOrgGateway({ now: () => START, cancellations: createMemoryCancellationStore() }),
      repo: createHistoryRepository({ baseDir: path.join(os.tmpdir(), 'opendeploy-unused-org-history') }),
      stagingRoot: path.join(os.tmpdir(), 'opendeploy-unused-staging'),
      now: () => new Date(START),
    })
    const saved = await real.saveSettings(id, {
      enabled: false,
      intervalMinutes: 30,
      selection: { all: false, types: ['ApexClass', 'Flow'], components: ['CustomObject:Invoice__c', 'ApexTrigger:OnInvoice'] },
    })
    expect(saved.ok).toBe(true)
    tracker = real

    expect(value(await call({ environment: 'Dev' }))).toEqual({
      environment: 'Dev',
      enabled: false,
      selection: { all: false, types: ['ApexClass', 'Flow'], componentCount: 2 },
      trackedComponentCount: 0,
      syncing: false,
      lastSync: null,
    })
  })
})

describe('catalog (R14.3)', () => {
  it('offers no tool that edits a Tracking_Selection, switches tracking, syncs, or deletes history', () => {
    const offending = TOOL_CATALOG.filter((tool) => {
      if (tool.annotations.readOnlyHint) return false
      const text = `${tool.name} ${tool.title}`.toLowerCase()
      return /track|histor|sync/.test(text)
    })
    expect(offending.map((t) => t.name)).toEqual([])
    // The only tracking tool reads the Local_Database and does not reach Salesforce.
    const tracking = TOOL_CATALOG.filter((t) => /tracking/.test(t.name))
    expect(tracking.map((t) => t.name)).toEqual(['get_tracking_status'])
    expect(tracking[0].annotations).toMatchObject({ readOnlyHint: true, openWorldHint: false })
  })
})
