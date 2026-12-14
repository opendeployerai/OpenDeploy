/**
 * Org history tracking end to end (pipeline-project-ux-and-org-tracking task 14.2):
 * the real Org_Tracker from `getOrgTracker()`, the real CliOrgGateway spawning
 * `test/fixtures/fake-sf-gateway.mjs` as `sf`, SQLite storage in a temporary
 * Data_Directory, and the History_Repository (real Git) under it. Everything
 * goes through the tracking and history route handlers, except the hybrid
 * comparison, which calls `compareChanges` with the same `historySidesFor`
 * the comparison routes use.
 *
 * The fake CLI answers from a scenario file that the test rewrites to change
 * "the org" between Syncs. The tests share one Data_Directory and run in order.
 *
 * Covers R8.6, R8.7, R9.1, R9.3, R9.4, R9.5, R9.8, R10.6, R11.1, R11.3, R12.1.
 */
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import * as historyRoute from '@/app/api/environments/[id]/history/route'
import * as versionRoute from '@/app/api/environments/[id]/history/version/route'
import * as trackingHistoryRoute from '@/app/api/environments/[id]/tracking/history/route'
import * as trackingRoute from '@/app/api/environments/[id]/tracking/route'
import * as syncRoute from '@/app/api/environments/[id]/tracking/sync/route'
import { resetConfigForTests } from '@/lib/config'
import { historySidesFor } from '@/lib/org-history/history-sides'
import { createHistoryRepository, orgHistoryBaseDir, type HistoryRepository } from '@/lib/org-history/repo'
import { getOrgTracker, setOrgTrackerForTests } from '@/lib/org-history/service'
import { setOrgGatewayForTests } from '@/lib/salesforce'
import { buildAuditTrailQuery } from '@/lib/salesforce/cli-gateway'
import { resetSfLocationForTests } from '@/lib/salesforce/cli-locate'
import { compareChanges } from '@/lib/salesforce/compare'
import { AUDIT_PAGE_SIZE } from '@/lib/salesforce/gateway'
import { getStorage, resetStorageForTests } from '@/lib/storage'
import type { Environment } from '@/lib/storage/types'

const BASE_URL = 'http://127.0.0.1:3000'
const FAKE_SF = path.resolve(__dirname, '../../test/fixtures/fake-sf-gateway.mjs')
const ENV_KEYS = [
  'HOME',
  'USERPROFILE',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_NOSYSTEM',
  'OPENDEPLOY_ORG_SOURCE',
  'OPENDEPLOY_DATA_DIR',
  'OPENDEPLOY_SF_PATH',
  'FAKE_SF_SCENARIO',
  'FAKE_SF_LOG',
] as const
const TIMEOUT = 180_000
const CLASSES = 'main/default/classes'
const META = '<?xml version="1.0" encoding="UTF-8"?>\n<ApexClass><apiVersion>62.0</apiVersion></ApexClass>\n'
const savedEnv: Record<string, string | undefined> = {}

// Response bodies are inspected loosely in these tests.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>
type Handler = (request: Request, context: { params: Promise<never> }) => Promise<Response>

let base: string
let dataDir: string
let logDir: string
let scenarioFile: string
let repo: HistoryRepository
let dev: Environment
let prod: Environment
let scratch: Environment

/* ------------------------------------------------------------ fake org */

type AuditRow = { id: string; date: string; user: string; section: string; display: string }

/** What the fake CLI reports. Every org answers the same; tests edit it between Syncs. */
const org = {
  classes: new Map<string, { lastModified: string; body: string }>(),
  audit: [] as AuditRow[],
  failAudit: null as string | null,
  retrieveDelayMs: 0,
}

function addAudit(date: string, user: string, display: string): void {
  org.audit.push({ id: `0Ym${String(org.audit.length + 1).padStart(12, '0')}`, date, user, section: 'Apex Class', display })
}

const soqlDate = (iso: string) => iso.replace('Z', '+0000')

/** Writes the scenario file the fake CLI reads on every call. */
async function writeScenario(): Promise<void> {
  const rows = [...org.audit].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id < b.id ? -1 : 1))
  const records = (list: AuditRow[]) =>
    list.map((row) => ({
      Id: row.id,
      CreatedDate: soqlDate(row.date),
      CreatedBy: { Name: row.user },
      Action: 'changedApexClass',
      Section: row.section,
      Display: row.display,
    }))
  const auditAnswer = (list: AuditRow[]) =>
    org.failAudit
      ? { json: { status: 1, name: 'INSUFFICIENT_ACCESS', message: org.failAudit }, exitCode: 1 }
      : { json: { status: 0, result: { records: records(list), totalSize: list.length, done: true } } }

  const scenario: Record<string, unknown> = {
    'org list': { fixture: 'org-list.json' },
    // Any other query is the SourceMember query: these orgs have no Source_Tracking.
    'data query': { fixture: 'source-member-invalid-type.json' },
    [`data query ${buildAuditTrailQuery({ since: null, limit: 1, order: 'desc' })}`]: auditAnswer(rows.slice(-1)),
  }
  // The tracker pages forward from its Sync_Point, which is always one of these dates.
  for (const row of rows) {
    scenario[`data query ${buildAuditTrailQuery({ since: row.date, limit: AUDIT_PAGE_SIZE })}`] = auditAnswer(rows)
  }

  const names = [...org.classes.keys()].sort()
  scenario['org list metadata ApexClass'] = {
    json: {
      status: 0,
      result: names.map((name, i) => ({
        createdById: '005000000000001AAA',
        createdByName: 'Ada Lovelace',
        createdDate: '2025-01-01T00:00:00.000Z',
        fileName: `classes/${name}.cls`,
        fullName: name,
        id: `01p${String(i + 1).padStart(12, '0')}AAA`,
        lastModifiedById: '005000000000001AAA',
        lastModifiedByName: 'Ada Lovelace',
        lastModifiedDate: org.classes.get(name)!.lastModified,
        manageableState: 'unmanaged',
        type: 'ApexClass',
      })),
    },
  }

  // `project retrieve start` runs in a Staging_Project; the tracker retrieves into `out/`,
  // a comparison into `source/` and `target/`. The gateway keeps only the requested ids.
  const files = names.flatMap((name) => [
    { fullName: name, type: 'ApexClass', state: 'Changed', filePath: `${CLASSES}/${name}.cls` },
    { fullName: name, type: 'ApexClass', state: 'Changed', filePath: `${CLASSES}/${name}.cls-meta.xml` },
  ])
  const writes = ['out', 'source', 'target'].flatMap((dir) =>
    names.flatMap((name) => [
      { path: `${dir}/${CLASSES}/${name}.cls`, content: org.classes.get(name)!.body },
      { path: `${dir}/${CLASSES}/${name}.cls-meta.xml`, content: META },
    ]),
  )
  scenario['project retrieve start'] = {
    json: { status: 0, result: { done: true, status: 'Succeeded', success: true, files, messages: [] } },
    writes,
    delayMs: org.retrieveDelayMs,
  }
  await writeFile(scenarioFile, JSON.stringify(scenario))
}

/* ------------------------------------------------------- fake CLI calls */

type CallRecord = { argv: string[]; start: number; end: number }

async function calls(): Promise<CallRecord[]> {
  const names = await readdir(logDir)
  const records = await Promise.all(names.map(async (n) => JSON.parse(await readFile(path.join(logDir, n), 'utf8')) as CallRecord))
  return records.sort((a, b) => a.start - b.start)
}

async function clearCalls(): Promise<void> {
  await rm(logDir, { recursive: true, force: true })
  await mkdir(logDir)
}

const isRetrieve = (r: CallRecord) => r.argv[0] === 'project' && r.argv[1] === 'retrieve'
const isListing = (r: CallRecord) => r.argv[0] === 'org' && r.argv[1] === 'list' && r.argv[2] === 'metadata'
/** The `--metadata` ids of a retrieve call. */
const retrievedIds = (r: CallRecord) => r.argv.flatMap((arg, i) => (r.argv[i - 1] === '--metadata' ? [arg] : [])).sort()
const targetOf = (r: CallRecord) => r.argv[r.argv.indexOf('--target-org') + 1]

/* --------------------------------------------------------------- routes */

async function call(handler: unknown, method: string, url: string, envId: string, body?: unknown) {
  const request = new Request(`${BASE_URL}${url}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const response = await (handler as Handler)(request, { params: Promise.resolve({ id: envId }) as Promise<never> })
  return { status: response.status, body: (await response.json()) as Json }
}

const saveTracking = (env: Environment, body: Json) => call(trackingRoute.PUT, 'PUT', `/api/environments/${env.id}/tracking`, env.id, body)
const getTracking = (env: Environment) => call(trackingRoute.GET, 'GET', `/api/environments/${env.id}/tracking`, env.id)
const syncNow = (env: Environment, full = false) =>
  call(syncRoute.POST, 'POST', `/api/environments/${env.id}/tracking/sync`, env.id, full ? { full: true } : {})
const versionsOf = (env: Environment, changeId: string) =>
  call(historyRoute.GET, 'GET', `/api/environments/${env.id}/history?changeId=${encodeURIComponent(changeId)}`, env.id)
const versionFiles = (env: Environment, changeId: string, commit: string) =>
  call(
    versionRoute.GET,
    'GET',
    `/api/environments/${env.id}/history/version?changeId=${encodeURIComponent(changeId)}&commit=${commit}`,
    env.id,
  )

const tracking = (components: string[], types: string[] = []) => ({
  enabled: true,
  intervalMinutes: 15,
  selection: { all: false, types, components },
})

/** A tracked class file as the history routes return it. */
const classPath = (name: string) => `${CLASSES}/${name}.cls`

/* ---------------------------------------------------------------- setup */

beforeAll(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'od-org-tracking-')))
  const home = path.join(base, 'home')
  await mkdir(home)
  const globalConfig = path.join(home, '.gitconfig')
  await writeFile(globalConfig, '')
  dataDir = path.join(base, 'data')
  await mkdir(dataDir)
  logDir = path.join(base, 'sf-log')
  await mkdir(logDir)
  scenarioFile = path.join(base, 'scenario.json')

  for (const key of ENV_KEYS) savedEnv[key] = process.env[key]
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.GIT_CONFIG_GLOBAL = globalConfig
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  process.env.OPENDEPLOY_ORG_SOURCE = 'cli'
  process.env.OPENDEPLOY_DATA_DIR = dataDir
  process.env.OPENDEPLOY_SF_PATH = FAKE_SF
  process.env.FAKE_SF_SCENARIO = scenarioFile
  process.env.FAKE_SF_LOG = logDir
  resetConfigForTests()
  resetSfLocationForTests()
  resetStorageForTests()
  setOrgGatewayForTests(null)
  setOrgTrackerForTests(null)

  org.classes.set('Alpha', { lastModified: '2026-01-01T00:00:00.000Z', body: 'public class Alpha {}\n' })
  org.classes.set('Beta', { lastModified: '2026-01-01T00:00:00.000Z', body: 'public class Beta {}\n' })
  addAudit('2026-01-01T00:00:00.000Z', 'Jane Admin', 'Changed Alpha')
  await writeScenario()

  // SQLite in the Data_Directory, as the Server_Process uses it.
  const storage = getStorage()
  const newEnv = (label: string, username: string, alias: string, orgType: 'sandbox' | 'production' | 'scratch') =>
    storage.environments.create({ label, username, alias, orgType, instanceUrl: null, mode: 'cli' })
  dev = await newEnv('DEV', 'dev@acme.example.sandbox', 'acme-dev', 'sandbox')
  prod = await newEnv('PROD', 'admin@acme.example', 'acme-prod', 'production')
  scratch = await newEnv('SCRATCH', 'test-abc123@example.com', 'feature-scratch', 'scratch')
  repo = createHistoryRepository({ baseDir: orgHistoryBaseDir(dataDir, 'cli') })
}, TIMEOUT)

afterAll(async () => {
  await getOrgTracker().idle()
  setOrgTrackerForTests(null)
  setOrgGatewayForTests(null)
  resetStorageForTests()
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  resetConfigForTests()
  resetSfLocationForTests()
  await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
}, TIMEOUT)

/* ---------------------------------------------------------------- tests */

describe('org history tracking with the fake CLI', () => {
  let firstCommit = ''

  it('runs the first Sync when tracking is turned on and commits every Tracked_Component (R9.1, R9.3, R9.4)', async () => {
    const saved = await saveTracking(dev, tracking([], ['ApexClass']))
    expect(saved.status).toBe(200)
    expect(saved.body.tracking).toMatchObject({ enabled: true, selection: { types: ['ApexClass'] } })
    await getOrgTracker().idle(dev.id)

    const { body } = await getTracking(dev)
    expect(body.tracking.recentSyncs[0]).toMatchObject({ kind: 'initial', status: 'succeeded', changedCount: 2, deletedCount: 0 })
    expect(body.tracking.componentCount).toBe(2)
    expect(body.tracking.syncPoint.auditAt).toBe('2026-01-01T00:00:00.000Z')

    const retrieves = (await calls()).filter(isRetrieve)
    expect(retrieves.map(retrievedIds)).toEqual([['ApexClass:Alpha', 'ApexClass:Beta']])

    // The History_Repository lives under the Data_Directory, one branch per Environment, no Remote (R9.1, R9.2, R9.6).
    expect(await repo.hasBranch(dev.id)).toBe(true)
    const log = await repo.log(dev.id)
    expect(log).toHaveLength(1)
    expect(log[0].subject).toBe('Sync DEV: 2 changed, 0 deleted')
    firstCommit = log[0].sha
    expect(await repo.readWorking(dev.id, classPath('Beta'))).toBe('public class Beta {}\n')
    expect(await repo.remotes()).toEqual([])
  }, TIMEOUT)

  it('refreshes only the changed component after an Audit_Entry, and lists its versions (R10.6, R9.4, R12.1)', async () => {
    org.classes.set('Alpha', { lastModified: '2026-01-02T00:00:00.000Z', body: 'public class Alpha { Integer x; }\n' })
    addAudit('2026-01-02T00:00:00.000Z', 'Sam Dev', 'Changed Alpha')
    await writeScenario()
    await clearCalls()

    const synced = await syncNow(dev)
    expect(synced.status).toBe(200)
    expect(synced.body.sync).toMatchObject({ kind: 'manual', status: 'succeeded', changedCount: 1, deletedCount: 0 })

    const made = await calls()
    expect(made.filter(isListing).map((r) => r.argv[r.argv.indexOf('--metadata-type') + 1])).toEqual(['ApexClass'])
    expect(made.filter(isRetrieve).map(retrievedIds)).toEqual([['ApexClass:Alpha']])

    const [latest] = await repo.log(dev.id, { maxCount: 1 })
    expect(latest.subject).toBe('Sync DEV: 1 changed, 0 deleted')
    expect(latest.body).toContain('Sam Dev Apex Class: Changed Alpha')

    const history = await versionsOf(dev, 'ApexClass:Alpha')
    expect(history.status).toBe(200)
    expect(history.body.tracked).toBe(true)
    expect(history.body.versions).toHaveLength(2)
    expect(history.body.versions[0]).toMatchObject({ commit: latest.sha, users: ['Sam Dev'], files: [classPath('Alpha')] })
    expect(history.body.versions[1].commit).toBe(firstCommit)

    // Beta did not change, so it has one version.
    expect((await versionsOf(dev, 'ApexClass:Beta')).body.versions).toHaveLength(1)
  }, TIMEOUT)

  it('returns the files of two versions for a diff (R12.2, R12.3)', async () => {
    const versions = (await versionsOf(dev, 'ApexClass:Alpha')).body.versions as Json[]
    const newer = await versionFiles(dev, 'ApexClass:Alpha', versions[0].commit)
    const older = await versionFiles(dev, 'ApexClass:Alpha', versions[1].commit)
    expect(newer.status).toBe(200)
    expect(older.status).toBe(200)
    const content = (body: Json) => Object.fromEntries((body.files as Json[]).map((f) => [f.path, f.content]))
    expect(content(older.body)).toEqual({ [classPath('Alpha')]: 'public class Alpha {}\n', [`${classPath('Alpha')}-meta.xml`]: META })
    expect(content(newer.body)[classPath('Alpha')]).toBe('public class Alpha { Integer x; }\n')
    expect(content(newer.body)[`${classPath('Alpha')}-meta.xml`]).toBe(META)

    const missing = await versionFiles(dev, 'ApexClass:Nope', versions[0].commit)
    expect(missing.status).toBe(404)
  }, TIMEOUT)

  it('creates no commit when a Sync finds nothing new (R9.5)', async () => {
    const before = await repo.log(dev.id)
    const synced = await syncNow(dev)
    expect(synced.body.sync).toMatchObject({ status: 'succeeded', changedCount: 0, deletedCount: 0, commitSha: null })
    expect(await repo.log(dev.id)).toEqual(before)
  }, TIMEOUT)

  it('deletes a component removed from the selection and keeps its earlier versions (R8.6)', async () => {
    org.classes.set('Gamma', { lastModified: '2026-01-03T00:00:00.000Z', body: 'public class Gamma {}\n' })
    await writeScenario()
    const saved = await saveTracking(dev, tracking(['ApexClass:Alpha', 'ApexClass:Gamma']))
    expect(saved.status).toBe(200)
    await clearCalls()

    const synced = await syncNow(dev)
    expect(synced.body.sync).toMatchObject({ status: 'succeeded', changedCount: 1, deletedCount: 1 })
    // The new selection item is retrieved; Alpha has not changed.
    expect((await calls()).filter(isRetrieve).map(retrievedIds)).toEqual([['ApexClass:Gamma']])
    expect(await repo.readWorking(dev.id, classPath('Beta'))).toBeNull()
    expect(await repo.readWorking(dev.id, classPath('Gamma'))).toBe('public class Gamma {}\n')
    expect(await repo.show(dev.id, firstCommit, classPath('Beta'))).toBe('public class Beta {}\n')

    const beta = await versionsOf(dev, 'ApexClass:Beta')
    expect(beta.body.tracked).toBe(false)
  }, TIMEOUT)

  it('deletes a component the org no longer has (R10.7)', async () => {
    org.classes.delete('Gamma')
    addAudit('2026-01-04T00:00:00.000Z', 'Jane Admin', 'Deleted Gamma')
    await writeScenario()
    await clearCalls()

    const synced = await syncNow(dev)
    expect(synced.body.sync).toMatchObject({ status: 'succeeded', changedCount: 0, deletedCount: 1 })
    expect((await calls()).filter(isRetrieve)).toEqual([])
    expect(await repo.readWorking(dev.id, classPath('Gamma'))).toBeNull()
    const [latest] = await repo.log(dev.id, { maxCount: 1 })
    expect(latest.subject).toBe('Sync DEV: 0 changed, 1 deleted')
    expect(latest.body).toContain('ApexClass:Gamma')
    expect((await getTracking(dev)).body.tracking.componentCount).toBe(1)
  }, TIMEOUT)

  it('reads tracked ids from history and retrieves the rest in a hybrid comparison (R11.1, R11.2, R11.4)', async () => {
    // The org's Alpha changes without an Audit_Entry, so the history still holds the synced version.
    org.classes.set('Alpha', { lastModified: '2026-01-02T00:00:00.000Z', body: 'public class Alpha { Integer y; }\n' })
    org.classes.set('Delta', { lastModified: '2026-01-05T00:00:00.000Z', body: 'public class Delta {}\n' })
    await writeScenario()
    await clearCalls()

    const results = await compareChanges(
      { sourceOrg: dev.username, targetOrg: prod.username, changeIds: ['ApexClass:Alpha', 'ApexClass:Delta'] },
      { historySides: await historySidesFor({ sourceEnvId: dev.id, targetEnvId: prod.id }) },
    )
    const point = (await getTracking(dev)).body.tracking.syncPoint
    const [alpha, delta] = results
    expect(alpha.origins).toEqual({ source: { kind: 'history', syncedAt: point.syncedAt }, target: { kind: 'live' } })
    expect(alpha.status).toBe('modified')
    expect(delta.origins).toEqual({ source: { kind: 'live' }, target: { kind: 'live' } })
    expect(delta.status).toBe('unchanged')

    const retrieves = (await calls()).filter(isRetrieve)
    const bySide = retrieves.map((r) => [targetOf(r), retrievedIds(r)])
    expect(bySide).toEqual(
      expect.arrayContaining([
        [expect.stringMatching(/dev@acme\.example\.sandbox|acme-dev/), ['ApexClass:Delta']],
        [expect.stringMatching(/admin@acme\.example|acme-prod/), ['ApexClass:Alpha', 'ApexClass:Delta']],
      ]),
    )
    expect(retrieves).toHaveLength(2)
    expect((await getTracking(dev)).body.tracking.recentSyncs[0]).toMatchObject({ kind: 'pre_compare', status: 'succeeded' })
  }, TIMEOUT)

  it('retrieves every id live with the reason when ensureFresh fails (R11.3)', async () => {
    org.failAudit = 'INSUFFICIENT_ACCESS: View Setup and Configuration is required'
    await writeScenario()
    await clearCalls()
    try {
      const results = await compareChanges(
        { sourceOrg: dev.username, targetOrg: prod.username, changeIds: ['ApexClass:Alpha', 'ApexClass:Delta'] },
        { historySides: await historySidesFor({ sourceEnvId: dev.id, targetEnvId: prod.id }) },
      )
      for (const result of results) {
        expect(result.origins.source.kind).toBe('live')
        expect(result.origins.source).toHaveProperty('reason', expect.stringContaining('View Setup and Configuration'))
        expect(result.origins.target).toEqual({ kind: 'live' })
      }
      // Both sides read the org's current Alpha, so it is unchanged now.
      expect(results.map((r) => r.status)).toEqual(['unchanged', 'unchanged'])
      const retrieves = (await calls()).filter(isRetrieve)
      expect(retrieves.map(retrievedIds)).toEqual([
        ['ApexClass:Alpha', 'ApexClass:Delta'],
        ['ApexClass:Alpha', 'ApexClass:Delta'],
      ])
      expect((await getTracking(dev)).body.tracking.recentSyncs[0]).toMatchObject({ kind: 'pre_compare', status: 'failed' })
    } finally {
      org.failAudit = null
      await writeScenario()
    }
  }, TIMEOUT)

  it('stops syncing when tracking is turned off and keeps the History_Branch (R8.7)', async () => {
    const off = await saveTracking(dev, { ...tracking(['ApexClass:Alpha']), enabled: false })
    expect(off.status).toBe(200)
    await clearCalls()

    const refused = await syncNow(dev)
    expect(refused.status).toBe(409)
    expect(refused.body.code).toBe('tracking_off')
    expect(await calls()).toEqual([])
    expect(await repo.hasBranch(dev.id)).toBe(true)
    expect((await versionsOf(dev, 'ApexClass:Alpha')).body.tracked).toBe(false)
  }, TIMEOUT)

  it('deletes the History_Branch and the Sync_Point on Delete history (R9.8)', async () => {
    const deleted = await call(trackingHistoryRoute.DELETE, 'DELETE', `/api/environments/${dev.id}/tracking/history`, dev.id)
    expect(deleted).toEqual({ status: 200, body: { deleted: true } })
    expect(await repo.hasBranch(dev.id)).toBe(false)
    const { body } = await getTracking(dev)
    expect(body.tracking).toMatchObject({ syncPoint: null, componentCount: 0, recentSyncs: [] })
    expect((await versionsOf(dev, 'ApexClass:Alpha')).body.versions).toEqual([])
    expect(await repo.remotes()).toEqual([])
  }, TIMEOUT)

  it('syncs two Environments in parallel onto their own branches (R9.2, R9.7)', async () => {
    org.retrieveDelayMs = 2_000
    await writeScenario()
    await clearCalls()
    try {
      const [a, b] = await Promise.all([saveTracking(prod, tracking([], ['ApexClass'])), saveTracking(scratch, tracking([], ['ApexClass']))])
      expect([a.status, b.status]).toEqual([200, 200])
      await getOrgTracker().idle()

      for (const env of [prod, scratch]) {
        const { body } = await getTracking(env)
        expect(body.tracking.recentSyncs[0]).toMatchObject({ kind: 'initial', status: 'succeeded', changedCount: 3 })
        const log = await repo.log(env.id)
        expect(log).toHaveLength(1)
        expect(log[0].subject).toBe(`Sync ${env.label}: 3 changed, 0 deleted`)
        expect(await repo.readWorking(env.id, classPath('Delta'))).toBe('public class Delta {}\n')
      }
      expect((await repo.log(prod.id))[0].sha).not.toBe((await repo.log(scratch.id))[0].sha)

      // The two retrieves ran at the same time.
      const retrieves = (await calls()).filter(isRetrieve)
      expect(retrieves).toHaveLength(2)
      expect(new Set(retrieves.map(targetOf)).size).toBe(2)
      const [first, second] = retrieves
      expect(second.start).toBeLessThan(first.end)
      expect(await repo.remotes()).toEqual([])
    } finally {
      org.retrieveDelayMs = 0
      await writeScenario()
    }
  }, TIMEOUT)
})
