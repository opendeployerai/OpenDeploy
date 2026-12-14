/**
 * Tracking and version history routes (R8.1, R9.8, R10.10, R10.11, R12.1,
 * R12.2). Validation, tracking off, and running-Sync refusals go through a
 * real Org_Tracker on MemoryStorage; successful Syncs, deletes, and history
 * reads use a recording tracker so no Git or `sf` process runs.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import * as historyRoute from '@/app/api/environments/[id]/history/route'
import * as versionRoute from '@/app/api/environments/[id]/history/version/route'
import * as deleteRoute from '@/app/api/environments/[id]/tracking/history/route'
import * as trackingRoute from '@/app/api/environments/[id]/tracking/route'
import * as syncRoute from '@/app/api/environments/[id]/tracking/sync/route'
import { createHistoryRepository } from '@/lib/org-history/repo'
import { setOrgTrackerForTests } from '@/lib/org-history/service'
import { createOrgTracker, type OrgTracker, type SyncRecord, type TrackingStatus } from '@/lib/org-history/tracker'
import { SampleOrgGateway } from '@/lib/salesforce/sample-gateway'
import { resetStorageForTests, setStorageForTests } from '@/lib/storage'
import { MemoryStorage } from '@/lib/storage/memory'

const BASE = 'http://127.0.0.1:3000/api/environments'
const COMMIT = 'a'.repeat(40)

let dataDir: string
let storage: MemoryStorage
let envId: string

function ctx(id: string) {
  return { params: Promise.resolve({ id }) }
}

function req(pathname: string, method = 'GET', body?: unknown): Request {
  return new Request(`${BASE}/${pathname}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

async function json(response: Response) {
  return { status: response.status, body: await response.json() }
}

function realTracker(): OrgTracker {
  return createOrgTracker({
    storage,
    gateway: new SampleOrgGateway(),
    repo: createHistoryRepository({ baseDir: path.join(dataDir, 'org-history') }),
    stagingRoot: path.join(dataDir, 'staging'),
    pollMs: 10,
  })
}

const SYNC: SyncRecord = {
  id: 'sync-1',
  envId: '',
  kind: 'manual',
  status: 'failed',
  changedCount: 0,
  deletedCount: 0,
  unmappedSections: [],
  commitSha: null,
  errorMessage: 'failed with token 00D000000000001!AQ0AQHqZ.secretsecretsecretsecretsecretsecretsecretsecret',
  ownerId: null,
  startedAt: '2026-01-02T10:00:00.000Z',
  finishedAt: '2026-01-02T10:01:00.000Z',
}

/** Records calls and returns canned results. */
function fakeTracker(calls: string[]): OrgTracker {
  const status = (id: string): TrackingStatus => ({
    envId: id,
    enabled: true,
    intervalMinutes: 15,
    selection: { all: false, types: ['ApexClass'], components: [] },
    lastCheckAt: null,
    syncPoint: null,
    componentCount: 1,
    running: null,
    recentSyncs: [],
  })
  return {
    async getStatus(id: string) {
      return status(id)
    },
    async syncNow(id: string, kind: 'manual' | 'full') {
      calls.push(`sync:${id}:${kind}`)
      return { ok: true as const, value: { ...SYNC, envId: id, kind } }
    },
    async deleteHistory(id: string) {
      calls.push(`delete:${id}`)
      return { ok: true as const, value: null }
    },
    async history(id: string, changeId: string) {
      calls.push(`history:${id}:${changeId}`)
      return [{ commit: COMMIT, committedAt: '2026-01-02T10:00:00Z', subject: 'Sync DEV: 1 changed, 0 deleted', users: ['Ada'], files: ['classes/A.cls'] }]
    },
    async readComponent(id: string, changeId: string, commit?: string) {
      calls.push(`read:${id}:${changeId}:${commit}`)
      return changeId === 'ApexClass:A'
        ? new Map([
            ['classes/A.cls-meta.xml', '<meta/>'],
            ['classes/A.cls', 'class A {}'],
          ])
        : null
    },
  } as unknown as OrgTracker
}

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-tracking-routes-'))
  storage = new MemoryStorage()
  setStorageForTests(storage)
  const env = await storage.environments.create({
    label: 'DEV',
    username: 'sample-dev',
    mode: 'sample',
    alias: null,
    orgType: 'sandbox',
    instanceUrl: null,
  })
  envId = env.id
})

afterEach(async () => {
  setOrgTrackerForTests(null)
  resetStorageForTests()
  await rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

describe('GET/PUT /api/environments/[id]/tracking (R8.1)', () => {
  beforeEach(() => setOrgTrackerForTests(realTracker()))

  it('returns the default status, saves settings, and reads them back', async () => {
    const initial = await json(await trackingRoute.GET(req(`${envId}/tracking`), ctx(envId)))
    expect(initial.status).toBe(200)
    expect(initial.body.tracking).toMatchObject({ envId, enabled: false, intervalMinutes: 15, syncPoint: null })

    const input = { enabled: false, intervalMinutes: 30, selection: { all: false, types: ['ApexClass', 'ApexClass'], components: ['ApexTrigger:T'] } }
    const saved = await json(await trackingRoute.PUT(req(`${envId}/tracking`, 'PUT', input), ctx(envId)))
    expect(saved.status).toBe(200)
    expect(saved.body.tracking).toMatchObject({
      intervalMinutes: 30,
      selection: { all: false, types: ['ApexClass'], components: ['ApexTrigger:T'] },
    })
    const again = await json(await trackingRoute.GET(req(`${envId}/tracking`), ctx(envId)))
    expect(again.body.tracking.intervalMinutes).toBe(30)
  })

  it('rejects unsupported types and bad ids with the invalid list (R8.5)', async () => {
    const input = { enabled: false, intervalMinutes: 15, selection: { all: false, types: ['NotAType'], components: ['nocolon'] } }
    const { status, body } = await json(await trackingRoute.PUT(req(`${envId}/tracking`, 'PUT', input), ctx(envId)))
    expect(status).toBe(400)
    expect(body.code).toBe('invalid_tracking_selection')
    expect(body.invalid).toEqual(['NotAType', 'nocolon'])
  })

  it('rejects intervals outside 5 to 1,440 minutes', async () => {
    for (const intervalMinutes of [4, 1441, 7.5]) {
      const input = { enabled: false, intervalMinutes, selection: { all: true, types: [], components: [] } }
      const { status, body } = await json(await trackingRoute.PUT(req(`${envId}/tracking`, 'PUT', input), ctx(envId)))
      expect(status).toBe(400)
      expect(body.code).toBe('tracking_interval_range')
    }
  })

  it('rejects a malformed body, an unknown environment, and a removed one', async () => {
    const bad = await json(await trackingRoute.PUT(req(`${envId}/tracking`, 'PUT', { enabled: 'yes' }), ctx(envId)))
    expect(bad).toMatchObject({ status: 400, body: { code: 'invalid_body' } })

    const missing = await json(await trackingRoute.GET(req('nope/tracking'), ctx('nope')))
    expect(missing).toMatchObject({ status: 404, body: { code: 'environment_not_found' } })

    await storage.environments.remove(envId)
    const input = { enabled: true, intervalMinutes: 15, selection: { all: true, types: [], components: [] } }
    const removed = await json(await trackingRoute.PUT(req(`${envId}/tracking`, 'PUT', input), ctx(envId)))
    expect(removed).toMatchObject({ status: 409, body: { code: 'environment_removed' } })
  })
})

describe('POST /api/environments/[id]/tracking/sync and DELETE tracking/history with a real tracker', () => {
  beforeEach(() => setOrgTrackerForTests(realTracker()))

  it('refuses to sync while tracking is off (R8.8)', async () => {
    const { status, body } = await json(await syncRoute.POST(req(`${envId}/tracking/sync`, 'POST'), ctx(envId)))
    expect(status).toBe(409)
    expect(body.code).toBe('tracking_off')
  })

  it('refuses a second Sync and Delete history while a Sync is running (R9.7, R9.8)', async () => {
    await storage.trackingSettings.save({ envId, enabled: true, intervalMinutes: 15, selection: { all: true, types: [], components: [] } })
    const running = await storage.orgSyncs.start({ envId, kind: 'scheduled', ownerId: null })

    const sync = await json(await syncRoute.POST(req(`${envId}/tracking/sync`, 'POST', { full: true }), ctx(envId)))
    expect(sync.status).toBe(409)
    expect(sync.body).toMatchObject({ code: 'sync_in_progress', sync: { id: running.id, status: 'running' } })

    const del = await json(await deleteRoute.DELETE(req(`${envId}/tracking/history`, 'DELETE'), ctx(envId)))
    expect(del.status).toBe(409)
    expect(del.body).toMatchObject({ code: 'sync_in_progress', sync: { id: running.id } })
  })
})

describe('tracking actions with a recording tracker', () => {
  let calls: string[]
  beforeEach(() => {
    calls = []
    setOrgTrackerForTests(fakeTracker(calls))
  })

  it('runs Sync now, Full resync, and redacts the Sync error (R10.10, R10.11)', async () => {
    const manual = await json(await syncRoute.POST(req(`${envId}/tracking/sync`, 'POST'), ctx(envId)))
    const full = await json(await syncRoute.POST(req(`${envId}/tracking/sync`, 'POST', { full: true }), ctx(envId)))
    expect(manual.status).toBe(200)
    expect(full.body.sync.kind).toBe('full')
    expect(calls).toEqual([`sync:${envId}:manual`, `sync:${envId}:full`])
    expect(manual.body.sync.errorMessage).not.toContain('secretsecret')

    const bad = await json(await syncRoute.POST(req(`${envId}/tracking/sync`, 'POST', { full: 'yes' }), ctx(envId)))
    expect(bad).toMatchObject({ status: 400, body: { code: 'invalid_body' } })
  })

  it('deletes the history, also for a removed environment (R9.8)', async () => {
    await storage.environments.remove(envId)
    const { status, body } = await json(await deleteRoute.DELETE(req(`${envId}/tracking/history`, 'DELETE'), ctx(envId)))
    expect(status).toBe(200)
    expect(body).toEqual({ deleted: true })
    expect(calls).toEqual([`delete:${envId}`])
  })

  it('lists versions and says whether the component is tracked (R12.1, R12.4)', async () => {
    const tracked = await json(await historyRoute.GET(req(`${envId}/history?changeId=ApexClass:A`), ctx(envId)))
    expect(tracked.status).toBe(200)
    expect(tracked.body).toMatchObject({ changeId: 'ApexClass:A', tracked: true, versions: [{ commit: COMMIT, users: ['Ada'] }] })

    const untracked = await json(await historyRoute.GET(req(`${envId}/history?changeId=ApexPage:P`), ctx(envId)))
    expect(untracked.body.tracked).toBe(false)

    const bad = await json(await historyRoute.GET(req(`${envId}/history?changeId=nocolon`), ctx(envId)))
    expect(bad).toMatchObject({ status: 400, body: { code: 'invalid_query' } })
  })

  it('returns one version of the component sorted by path, or 404 (R12.2)', async () => {
    const found = await json(await versionRoute.GET(req(`${envId}/history/version?changeId=ApexClass:A&commit=${COMMIT}`), ctx(envId)))
    expect(found.status).toBe(200)
    expect(found.body.files).toEqual([
      { path: 'classes/A.cls', content: 'class A {}' },
      { path: 'classes/A.cls-meta.xml', content: '<meta/>' },
    ])
    expect(calls).toEqual([`read:${envId}:ApexClass:A:${COMMIT}`])

    const missing = await json(await versionRoute.GET(req(`${envId}/history/version?changeId=ApexClass:B&commit=${COMMIT}`), ctx(envId)))
    expect(missing).toMatchObject({ status: 404, body: { code: 'version_not_found' } })

    const badCommit = await json(await versionRoute.GET(req(`${envId}/history/version?changeId=ApexClass:A&commit=HEAD~1`), ctx(envId)))
    expect(badCommit).toMatchObject({ status: 400, body: { code: 'invalid_query' } })
  })
})
