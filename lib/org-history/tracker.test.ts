/**
 * Org_Tracker with a fake gateway, memory storage, and a temporary History_Repository
 * (R8.6, R8.7, R9.3 to R9.5, R9.7, R9.8, R10.1, R10.4 to R10.11, R12.1 to R12.3).
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { AUDIT_PAGE_SIZE, type AuditTrailQuery, type OrgGateway, type RetrieveResult } from '../salesforce/gateway'
import { MemoryStorage } from '../storage/memory'
import type { AuditEntry } from './audit-map'
import { compareDates } from './plan'
import { createHistoryRepository, type HistoryRepository } from './repo'
import {
  createOrgTracker,
  formatCommitMessage,
  parseAuditUsers,
  readAuditEntries,
  type OrgTracker,
} from './tracker'

const ENV_KEYS = ['HOME', 'USERPROFILE', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'] as const
const savedEnv: Record<string, string | undefined> = {}
let tmp: string
let counter = 0

beforeAll(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'od-tracker-'))
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k]
  const home = path.join(tmp, 'home')
  await mkdir(home)
  await writeFile(path.join(home, '.gitconfig'), '')
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.GIT_CONFIG_GLOBAL = path.join(home, '.gitconfig')
  process.env.GIT_CONFIG_NOSYSTEM = '1'
})

afterAll(async () => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
  await rm(tmp, { recursive: true, force: true, maxRetries: 3 })
})

/* ------------------------------------------------------------ fake org */

type Component = { lastModified: string; files: Record<string, string> }

function classFiles(name: string, body: string): Record<string, string> {
  return {
    [`classes/${name}.cls`]: body,
    [`classes/${name}.cls-meta.xml`]: '<ApexClass><apiVersion>62.0</apiVersion></ApexClass>\n',
  }
}

/** An org the fake gateway answers from; tests edit it between Syncs. */
class FakeOrg {
  components = new Map<string, Component>()
  audit: AuditEntry[] = []
  sourceTracking: Map<string, string> | null = null
  problems = new Map<string, string>()
  failAudit: string | null = null
  retrieveDelayMs = 0
  calls: { audit: AuditTrailQuery[]; list: string[]; retrieve: string[][] } = { audit: [], list: [], retrieve: [] }

  set(id: string, lastModified: string, files: Record<string, string>) {
    this.components.set(id, { lastModified, files })
  }

  addAudit(entry: Partial<AuditEntry> & { date: string; section: string }) {
    this.audit.push({ id: `0Ym${String(this.audit.length).padStart(12, '0')}`, user: 'Jane Admin', action: 'changed', display: 'Changed something', ...entry })
  }

  resetCalls() {
    this.calls = { audit: [], list: [], retrieve: [] }
  }

  gateway(): OrgGateway {
    return {
      mode: 'cli',
      listOrgs: async () => [],
      listChanges: async () => ({ tracking: false, changes: [] }),
      queryAuditTrail: async (_org, query) => {
        this.calls.audit.push(query)
        if (this.failAudit) throw new Error(this.failAudit)
        const sinceSec = query.since === null ? null : Math.floor(Date.parse(query.since) / 1000) * 1000
        const rows = this.audit
          .filter((e) => sinceSec === null || Date.parse(e.date) >= sinceSec)
          .sort((a, b) => compareDates(a.date, b.date) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        if (query.order === 'desc') rows.reverse()
        return rows.slice(0, query.limit)
      },
      listSourceMemberChanges: async () => this.sourceTracking,
      listMetadataComponents: async (_org, type) => {
        this.calls.list.push(type)
        const out = new Map<string, string>()
        for (const [id, c] of this.components) if (id.startsWith(`${type}:`)) out.set(id.slice(type.length + 1), c.lastModified)
        return out
      },
      retrieve: async (_org, ids, outputDir): Promise<RetrieveResult> => {
        this.calls.retrieve.push([...ids])
        if (this.retrieveDelayMs) await new Promise((r) => setTimeout(r, this.retrieveDelayMs))
        const result: RetrieveResult = { files: [], problems: [] }
        for (const id of ids) {
          const problem = this.problems.get(id)
          if (problem) {
            result.problems.push({ changeId: id, problem })
            continue
          }
          const component = this.components.get(id)
          if (!component) continue
          const [type, fullName] = id.split(':')
          for (const [rel, content] of Object.entries(component.files)) {
            const target = path.join(outputDir, ...rel.split('/'))
            await mkdir(path.dirname(target), { recursive: true })
            await writeFile(target, content)
            result.files.push({ changeId: id, type, fullName, fileName: rel })
          }
        }
        return result
      },
      startValidation: async () => ({ jobId: 'x' }),
      startDeploy: async () => ({ jobId: 'x' }),
      quickDeploy: async () => ({ jobId: 'x' }),
      report: async () => {
        throw new Error('unused')
      },
      cancel: async () => undefined,
    }
  }
}

/* --------------------------------------------------------------- setup */

let org: FakeOrg
let storage: MemoryStorage
let repo: HistoryRepository
let tracker: OrgTracker
let envId: string
let clock: number

const SELECTION = { all: false, types: ['ApexClass'], components: [] }

beforeEach(async () => {
  const dir = path.join(tmp, `case-${++counter}`)
  org = new FakeOrg()
  org.set('ApexClass:Alpha', '2026-01-01T00:00:00.000Z', classFiles('Alpha', 'public class Alpha {}\n'))
  org.set('ApexClass:Beta', '2026-01-01T00:00:00.000Z', classFiles('Beta', 'public class Beta {}\r\n'))
  org.set('Flow:Ignored', '2026-01-01T00:00:00.000Z', { 'flows/Ignored.flow-meta.xml': '<Flow/>' })
  org.addAudit({ date: '2026-01-01T00:00:00.000Z', section: 'Apex Class' })
  storage = new MemoryStorage()
  const env = await storage.environments.create({
    username: 'dev@example.com',
    alias: 'dev',
    label: 'DEV',
    orgType: 'sandbox',
    instanceUrl: null,
    mode: 'cli',
  })
  envId = env.id
  repo = createHistoryRepository({ baseDir: path.join(dir, 'org-history') })
  clock = Date.parse('2026-02-01T00:00:00.000Z')
  tracker = createOrgTracker({
    storage,
    gateway: org.gateway(),
    repo,
    stagingRoot: path.join(dir, 'staging'),
    now: () => new Date((clock += 1000)),
    pollMs: 10,
  })
})

async function enable(selection = SELECTION) {
  const saved = await tracker.saveSettings(envId, { enabled: true, intervalMinutes: 15, selection })
  expect(saved.ok).toBe(true)
  await tracker.idle()
}

async function workingFile(rel: string): Promise<string | null> {
  return readFile(path.join(repo.baseDir, 'worktrees', envId, 'force-app', ...rel.split('/')), 'utf8').catch(() => null)
}

/* --------------------------------------------------------------- tests */

describe('first Sync', () => {
  it('runs an initial Sync when tracking is turned on and commits every Tracked_Component (R9.3, R9.4)', async () => {
    await enable()
    const [sync] = await storage.orgSyncs.listRecent(envId)
    expect(sync).toMatchObject({ kind: 'initial', status: 'succeeded', changedCount: 2, deletedCount: 0 })
    expect(sync.commitSha).toMatch(/^[0-9a-f]{40}$/)
    expect(org.calls.retrieve).toEqual([['ApexClass:Alpha', 'ApexClass:Beta']])

    const files = await tracker.readComponent(envId, 'ApexClass:Beta')
    expect(files).toEqual(new Map(Object.entries(classFiles('Beta', 'public class Beta {}\r\n'))))
    expect(await tracker.readComponent(envId, 'Flow:Ignored')).toBeNull()

    const point = await storage.trackingSyncPoints.get(envId)
    expect(point?.auditAt).toBe('2026-01-01T00:00:00.000Z')
    const [commit] = await repo.log(envId)
    expect(commit.subject).toBe('Sync DEV: 2 changed, 0 deleted')
    expect(await repo.remotes()).toEqual([])
  })

  it('validates the selection and interval', async () => {
    const bad = await tracker.saveSettings(envId, {
      enabled: true,
      intervalMinutes: 15,
      selection: { all: false, types: ['Nope'], components: [] },
    })
    expect(bad).toMatchObject({ ok: false, error: { code: 'invalid_tracking_selection', invalid: ['Nope'] } })
    const range = await tracker.saveSettings(envId, { enabled: true, intervalMinutes: 4, selection: SELECTION })
    expect(range).toMatchObject({ ok: false, error: { code: 'tracking_interval_range' } })
  })
})

describe('incremental Syncs', () => {
  beforeEach(async () => {
    await enable()
    org.resetCalls()
  })

  it('lists only affected types and retrieves only changed components (R10.4, R10.6, R12.1 to R12.3)', async () => {
    org.set('ApexClass:Alpha', '2026-01-02T00:00:00.000Z', classFiles('Alpha', 'public class Alpha { Integer x; }\n'))
    org.addAudit({ date: '2026-01-02T00:00:00.000Z', section: 'Apex Class', user: 'Sam Dev', display: 'Changed Alpha' })

    const result = await tracker.syncNow(envId, 'manual')
    expect(result).toMatchObject({ ok: true, value: { kind: 'manual', status: 'succeeded', changedCount: 1 } })
    expect(org.calls.list).toEqual(['ApexClass'])
    expect(org.calls.retrieve).toEqual([['ApexClass:Alpha']])
    expect(org.calls.audit[0]).toMatchObject({ since: '2026-01-01T00:00:00.000Z', limit: AUDIT_PAGE_SIZE })

    const versions = await tracker.history(envId, 'ApexClass:Alpha')
    expect(versions).toHaveLength(2)
    expect(versions[0].users).toEqual(['Sam Dev'])
    expect(versions[0].files).toEqual(['classes/Alpha.cls'])
    expect(versions[1].files).toEqual(['classes/Alpha.cls', 'classes/Alpha.cls-meta.xml'])

    const [latest] = await repo.log(envId, { maxCount: 1 })
    expect(latest.body).toContain('2026-01-02T00:00:00.000Z Sam Dev Apex Class: Changed Alpha')
    expect(latest.body).toContain('ApexClass:Alpha')

    const old = await tracker.readComponent(envId, 'ApexClass:Alpha', versions[1].commit)
    expect(old?.get('classes/Alpha.cls')).toBe('public class Alpha {}\n')
    const current = await tracker.readComponent(envId, 'ApexClass:Alpha')
    expect(current?.get('classes/Alpha.cls')).toBe('public class Alpha { Integer x; }\n')
    expect((await storage.trackingSyncPoints.get(envId))?.auditAt).toBe('2026-01-02T00:00:00.000Z')
  })

  it('creates no commit when nothing changed (R9.5)', async () => {
    org.addAudit({ date: '2026-01-03T00:00:00.000Z', section: 'Apex Class' })
    org.set('ApexClass:Beta', '2026-01-03T00:00:00.000Z', classFiles('Beta', 'public class Beta {}\r\n'))
    const before = await repo.log(envId)
    const result = await tracker.syncNow(envId, 'manual')
    expect(result).toMatchObject({ ok: true, value: { status: 'succeeded', changedCount: 0, commitSha: null } })
    expect(org.calls.retrieve).toEqual([['ApexClass:Beta']])
    expect(await repo.log(envId)).toEqual(before)
    expect((await storage.trackedComponents.get(envId, 'ApexClass:Beta'))?.lastModified).toBe('2026-01-03T00:00:00.000Z')
  })

  it('deletes components the org no longer has (R10.7)', async () => {
    org.components.delete('ApexClass:Beta')
    org.addAudit({ date: '2026-01-03T00:00:00.000Z', section: 'Apex Class', display: 'Deleted Beta' })
    const result = await tracker.syncNow(envId, 'manual')
    expect(result).toMatchObject({ ok: true, value: { deletedCount: 1, changedCount: 0 } })
    expect(await storage.trackedComponents.get(envId, 'ApexClass:Beta')).toBeNull()
    expect(await workingFile('classes/Beta.cls')).toBeNull()
  })

  it('deletes components removed from the selection and keeps their earlier versions (R8.6)', async () => {
    await tracker.saveSettings(envId, {
      enabled: true,
      intervalMinutes: 15,
      selection: { all: false, types: [], components: ['ApexClass:Alpha'] },
    })
    const result = await tracker.syncNow(envId, 'manual')
    expect(result).toMatchObject({ ok: true, value: { deletedCount: 1 } })
    expect(await workingFile('classes/Beta.cls')).toBeNull()
    expect(await workingFile('classes/Alpha.cls')).not.toBeNull()
    const first = (await repo.log(envId)).at(-1)!
    expect(await repo.show(envId, first.sha, 'classes/Beta.cls')).toBe('public class Beta {}\r\n')
  })

  it('adds Source_Tracking changes to the retrieve (R10.5)', async () => {
    org.sourceTracking = new Map([['ApexClass:Beta', '2026-01-05T00:00:00.000Z']])
    org.set('ApexClass:Beta', '2026-01-05T00:00:00.000Z', classFiles('Beta', 'public class Beta { }\n'))
    const result = await tracker.syncNow(envId, 'manual')
    expect(result).toMatchObject({ ok: true, value: { changedCount: 1 } })
    expect(org.calls.list).toEqual([])
    expect(org.calls.retrieve).toEqual([['ApexClass:Beta']])
  })

  it('records unmapped sections and lists every tracked type for them (R10.3, R13.4)', async () => {
    org.addAudit({ date: '2026-01-04T00:00:00.000Z', section: 'Something New' })
    const result = await tracker.syncNow(envId, 'manual')
    expect(result).toMatchObject({ ok: true, value: { unmappedSections: ['Something New'] } })
    expect(org.calls.list).toEqual(['ApexClass'])
  })

  it('retrieves everything on Full resync (R10.11)', async () => {
    const result = await tracker.syncNow(envId, 'full')
    expect(result).toMatchObject({ ok: true, value: { kind: 'full', status: 'succeeded' } })
    expect(org.calls.retrieve).toEqual([['ApexClass:Alpha', 'ApexClass:Beta']])
  })

  it('keeps the Sync_Point and records the error when a Sync fails (R10.9)', async () => {
    const before = await storage.trackingSyncPoints.get(envId)
    org.failAudit = 'INSUFFICIENT_ACCESS: View Setup and Configuration is required'
    const result = await tracker.syncNow(envId, 'manual')
    expect(result).toMatchObject({ ok: true, value: { status: 'failed', errorMessage: org.failAudit } })
    expect(await storage.trackingSyncPoints.get(envId)).toEqual(before)
  })

  it('advances only successful components and keeps the audit point when one fails (R10.8)', async () => {
    org.set('ApexClass:Alpha', '2026-01-06T00:00:00.000Z', classFiles('Alpha', 'A2\n'))
    org.set('ApexClass:Beta', '2026-01-06T00:00:00.000Z', classFiles('Beta', 'B2\n'))
    org.problems.set('ApexClass:Beta', 'UNKNOWN_EXCEPTION: retrieve failed')
    org.addAudit({ date: '2026-01-06T00:00:00.000Z', section: 'Apex Class' })

    const result = await tracker.syncNow(envId, 'manual')
    expect(result).toMatchObject({ ok: true, value: { status: 'succeeded', changedCount: 1 } })
    expect(result.ok && result.value.errorMessage).toContain('ApexClass:Beta')
    expect((await storage.trackedComponents.get(envId, 'ApexClass:Alpha'))?.lastModified).toBe('2026-01-06T00:00:00.000Z')
    expect((await storage.trackedComponents.get(envId, 'ApexClass:Beta'))?.lastModified).toBe('2026-01-01T00:00:00.000Z')
    expect((await storage.trackingSyncPoints.get(envId))?.auditAt).toBe('2026-01-01T00:00:00.000Z')

    org.problems.clear()
    org.resetCalls()
    await tracker.syncNow(envId, 'manual')
    expect(org.calls.retrieve).toEqual([['ApexClass:Beta']])
    expect((await storage.trackingSyncPoints.get(envId))?.auditAt).toBe('2026-01-06T00:00:00.000Z')
  })

  it('refuses a second Sync while one runs (R9.7)', async () => {
    org.set('ApexClass:Alpha', '2026-01-07T00:00:00.000Z', classFiles('Alpha', 'A3\n'))
    org.addAudit({ date: '2026-01-07T00:00:00.000Z', section: 'Apex Class' })
    org.retrieveDelayMs = 200
    const first = tracker.syncNow(envId, 'manual')
    await new Promise((r) => setTimeout(r, 50))
    const second = await tracker.syncNow(envId, 'manual')
    expect(second).toMatchObject({ ok: false, error: { code: 'sync_in_progress' } })
    expect((await first).ok).toBe(true)
  })

  it('does not sync when tracking is off and keeps the history (R8.7, R8.8)', async () => {
    await tracker.saveSettings(envId, { enabled: false, intervalMinutes: 15, selection: SELECTION })
    org.resetCalls()
    expect(await tracker.syncNow(envId, 'manual')).toMatchObject({ ok: false, error: { code: 'tracking_off' } })
    expect(org.calls.audit).toEqual([])
    expect(await repo.hasBranch(envId)).toBe(true)
    expect(await tracker.ensureFresh(envId, 1000)).toMatchObject({ ok: false })
  })

  it('deletes the branch and stored rows on Delete history (R9.8)', async () => {
    expect(await tracker.deleteHistory(envId)).toEqual({ ok: true, value: null })
    expect(await repo.hasBranch(envId)).toBe(false)
    expect(await storage.trackingSyncPoints.get(envId)).toBeNull()
    expect(await storage.trackedComponents.list(envId)).toEqual([])
    expect(await storage.orgSyncs.listRecent(envId)).toEqual([])
    expect((await storage.trackingSettings.get(envId))?.enabled).toBe(true)
  })
})

describe('ensureFresh', () => {
  beforeEach(async () => {
    await enable()
  })

  it('runs a pre_compare Sync and returns the sync time', async () => {
    const fresh = await tracker.ensureFresh(envId, 10_000)
    const point = await storage.trackingSyncPoints.get(envId)
    expect(fresh).toEqual({ ok: true, syncedAt: point!.syncedAt })
    expect((await storage.orgSyncs.listRecent(envId))[0].kind).toBe('pre_compare')
  })

  it('gives up after the budget and lets the Sync finish in the background', async () => {
    org.set('ApexClass:Alpha', '2026-01-08T00:00:00.000Z', classFiles('Alpha', 'A4\n'))
    org.addAudit({ date: '2026-01-08T00:00:00.000Z', section: 'Apex Class' })
    org.retrieveDelayMs = 300
    const fresh = await tracker.ensureFresh(envId, 20)
    expect(fresh.ok).toBe(false)
    await tracker.idle(envId)
    expect((await storage.orgSyncs.listRecent(envId))[0]).toMatchObject({ kind: 'pre_compare', status: 'succeeded' })
  })

  it('reports a failed check', async () => {
    org.failAudit = 'audit unavailable'
    expect(await tracker.ensureFresh(envId, 10_000)).toEqual({ ok: false, reason: 'audit unavailable' })
  })
})

describe('audit paging', () => {
  it('pages 2,000 rows at a time and drops entries at or before the Sync_Point (R10.1)', async () => {
    const fake = new FakeOrg()
    const base = Date.parse('2026-03-01T00:00:00.000Z')
    for (let i = 0; i < 4500; i++) {
      // Three entries per second, so page boundaries fall inside a second.
      fake.addAudit({ date: new Date(base + Math.floor(i / 3) * 1000).toISOString(), section: 'Apex Class' })
    }
    const point = fake.audit[10]
    const { entries, truncated } = await readAuditEntries(
      fake.gateway() as Required<OrgGateway>,
      'dev',
      point.date,
      point.id,
    )
    expect(truncated).toBe(false)
    expect(entries.map((e) => e.id)).toEqual(fake.audit.slice(11).map((e) => e.id))
    expect(fake.calls.audit.length).toBe(3)
    expect(fake.calls.audit.every((q) => q.limit === AUDIT_PAGE_SIZE)).toBe(true)
  })
})

describe('commit message', () => {
  it('lists changes, deletes, audit lines, and user trailers (R9.4, R12.1)', () => {
    const message = formatCommitMessage({
      label: 'UAT\nbox',
      changed: ['ApexClass:A'],
      deleted: ['Flow:B'],
      entries: [
        { id: '1', date: '2026-01-01T00:00:00.000Z', user: 'Jane Admin', action: 'a', section: 'Apex Class', display: 'Changed A' },
      ],
    })
    expect(message.split('\n')[0]).toBe('Sync UAT box: 1 changed, 1 deleted')
    expect(message).toContain('  ApexClass:A')
    expect(message).toContain('  Flow:B')
    expect(message).toContain('2026-01-01T00:00:00.000Z Jane Admin Apex Class: Changed A')
    expect(parseAuditUsers(message)).toEqual(['Jane Admin'])
  })
})
