/**
 * The change source route and the deployment review route pass `historySides`
 * to `compareChanges`: a tracked side is read from history, and `?live=1`
 * retrieves both sides (R11.2, R11.4, R11.5).
 */
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import * as sourceRoute from '@/app/api/environments/[id]/changes/[changeId]/source/route'
import { resetConfigForTests } from '@/lib/config'
import { liveFlag } from '@/lib/org-history/history-sides'
import { setOrgTrackerForTests as setOrgTracker } from '@/lib/org-history/service'
import type { OrgTracker, TrackingStatus } from '@/lib/org-history/tracker'
import { setOrgGatewayForTests } from '@/lib/salesforce'
import { SampleOrgGateway } from '@/lib/salesforce/sample-gateway'
import { resetStorageForTests, setStorageForTests } from '@/lib/storage'
import { MemoryStorage } from '@/lib/storage/memory'
import type { NewEnvironment } from '@/lib/storage/types'

const SYNCED = '2026-01-02T10:42:00.000Z'

let dataDir: string
let storage: MemoryStorage
let previousEnv: Record<string, string | undefined>
let gateway: SampleOrgGateway
let retrievedFrom: string[]
let trackerCalls: string[]

const env = (label: string, username: string): NewEnvironment => ({
  label,
  username,
  mode: 'sample',
  alias: null,
  orgType: 'sandbox',
  instanceUrl: null,
})

/** Tracks everything on `trackedEnvId` and serves `files` for every id there. */
function fakeTracker(trackedEnvId: string, files: Map<string, string>): OrgTracker {
  return {
    async getStatus(envId: string) {
      trackerCalls.push(`status:${envId}`)
      const status: TrackingStatus = {
        envId,
        enabled: envId === trackedEnvId,
        intervalMinutes: 15,
        selection: { all: true, types: [], components: [] },
        lastCheckAt: null,
        syncPoint: { auditAt: null, syncedAt: SYNCED },
        componentCount: 1,
        running: null,
        recentSyncs: [],
      }
      return status
    },
    async ensureFresh(envId: string) {
      trackerCalls.push(`fresh:${envId}`)
      return { ok: true as const, syncedAt: SYNCED }
    },
    async readComponent(envId: string) {
      trackerCalls.push(`read:${envId}`)
      return new Map(files)
    },
  } as unknown as OrgTracker
}

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-compare-history-'))
  previousEnv = { OPENDEPLOY_ORG_SOURCE: process.env.OPENDEPLOY_ORG_SOURCE, OPENDEPLOY_DATA_DIR: process.env.OPENDEPLOY_DATA_DIR }
  process.env.OPENDEPLOY_ORG_SOURCE = 'sample'
  process.env.OPENDEPLOY_DATA_DIR = dataDir
  resetConfigForTests()
  storage = new MemoryStorage()
  setStorageForTests(storage)
  gateway = new SampleOrgGateway()
  retrievedFrom = []
  trackerCalls = []
  const inner = gateway.retrieve.bind(gateway)
  gateway.retrieve = async (org, ids, outputDir) => {
    retrievedFrom.push(org)
    return inner(org, ids, outputDir)
  }
  setOrgGatewayForTests(gateway)
})

afterEach(async () => {
  setOrgTracker(null)
  setOrgGatewayForTests(null)
  resetStorageForTests()
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  resetConfigForTests()
  await rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

describe('change source route with tracked history', () => {
  async function getSource(query: string) {
    const changes = (await gateway.listChanges('sample-dev', { windowDays: 30, now: new Date() })).changes
    const changeId = changes.find((change) => change.kind !== 'deleted')!.id
    const source = await storage.environments.create(env('Dev', 'sample-dev'))
    const target = await storage.environments.create(env('Prod', 'sample-prod'))
    setOrgTracker(fakeTracker(source.id, new Map([['history/only.txt', 'from history']])))
    const response = await sourceRoute.GET(
      new Request(`http://127.0.0.1:3000/api/environments/${source.id}/changes/${encodeURIComponent(changeId)}/source?target=${target.id}${query}`),
      { params: Promise.resolve({ id: source.id, changeId: encodeURIComponent(changeId) }) },
    )
    return { status: response.status, body: await response.json(), source, target }
  }

  it('reads the tracked source side from history and retrieves the untracked target', async () => {
    const { status, body, source, target } = await getSource('')

    expect(status).toBe(200)
    expect(body.comparison.origins).toEqual({ source: { kind: 'history', syncedAt: SYNCED }, target: { kind: 'live' } })
    expect(body.comparison.files.map((f: { path: string }) => f.path)).toContain('history/only.txt')
    expect(retrievedFrom).toEqual(['sample-prod'])
    expect(trackerCalls).toEqual([`status:${source.id}`, `fresh:${source.id}`, `read:${source.id}`, `status:${target.id}`])
  })

  it('retrieves both sides and skips the tracker with ?live=1', async () => {
    const { status, body } = await getSource('&live=1')

    expect(status).toBe(200)
    expect(body.comparison.origins).toEqual({ source: { kind: 'live' }, target: { kind: 'live' } })
    expect(retrievedFrom).toEqual(['sample-dev', 'sample-prod'])
    expect(trackerCalls).toEqual([])
  })
})

describe('liveFlag', () => {
  it('accepts 1 and true only', () => {
    expect([liveFlag('1'), liveFlag('true'), liveFlag('0'), liveFlag(''), liveFlag(null)]).toEqual([true, true, false, false, false])
  })
})
