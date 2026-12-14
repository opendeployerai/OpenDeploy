/**
 * SampleOrgTracker (R15.3): simulated Audit_Entries and content edits are
 * committed to `<dataDir>/org-history-sample`, and no Salesforce CLI process
 * is started. `node:child_process` is spied on (git still runs for the
 * History_Repository).
 */
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const spawnSpy = vi.hoisted(() => ({ calls: [] as { command: string; args: readonly string[] }[] }))

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  const spawn = ((command: string, args?: readonly string[], options?: object) => {
    spawnSpy.calls.push({ command, args: args ?? [] })
    return actual.spawn(command, (args ?? []) as string[], options ?? {})
  }) as typeof actual.spawn
  return { ...actual, spawn }
})

import { createMemoryCancellationStore, SampleOrgGateway } from '../salesforce/sample-gateway'
import { MemoryStorage } from '../storage/memory'
import { createHistoryRepository, orgHistoryBaseDir } from './repo'
import {
  SAMPLE_ACTIVITY_EPOCH,
  SAMPLE_ACTIVITY_INTERVAL_MS,
  createSampleOrgTracker,
  withSampleActivity,
} from './sample-tracker'
import type { OrgTracker } from './tracker'

const ENV_KEYS = ['HOME', 'USERPROFILE', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'] as const
const savedEnv: Record<string, string | undefined> = {}
let tmp: string
let counter = 0

beforeAll(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'od-sample-tracker-'))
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

const ORG = 'sample-dev@opendeploy.sample'
const SELECTION = { all: false, types: ['ApexClass', 'ApexTrigger', 'LightningComponentBundle', 'ApexPage'], components: [] }

let dataDir: string
let storage: MemoryStorage
let envId: string
let activityClock: number
let base: SampleOrgGateway
let tracker: OrgTracker

beforeEach(async () => {
  dataDir = path.join(tmp, `case-${++counter}`)
  storage = new MemoryStorage()
  const env = await storage.environments.create({
    username: ORG,
    alias: 'sample-dev',
    label: 'DEV',
    orgType: 'sandbox',
    instanceUrl: null,
    mode: 'sample',
  })
  envId = env.id
  activityClock = SAMPLE_ACTIVITY_EPOCH + 100 * SAMPLE_ACTIVITY_INTERVAL_MS + 1000
  base = new SampleOrgGateway({ cancellations: createMemoryCancellationStore() })
  tracker = createSampleOrgTracker({
    storage,
    gateway: base,
    dataDir,
    stagingRoot: path.join(dataDir, 'staging'),
    activityNow: () => activityClock,
    pollMs: 10,
  })
  spawnSpy.calls.length = 0
})

function isSfCommand(command: string, args: readonly string[]): boolean {
  const name = path.basename(command).toLowerCase()
  if (/^(sf|sfdx)(\.(cmd|exe|ps1))?$/.test(name)) return true
  return args.some((arg) => /[\\/]@salesforce[\\/]cli[\\/]/i.test(arg) || /^(sf|sfdx)(\.cmd)?$/i.test(path.basename(arg)))
}

describe('sample activity gateway', () => {
  it('produces Audit_Entries over time and advances the edited components', async () => {
    const gateway = withSampleActivity(base, { now: () => activityClock })
    const [newest] = await gateway.queryAuditTrail(ORG, { since: null, limit: 1, order: 'desc' })
    expect(newest.date).toBe(new Date(SAMPLE_ACTIVITY_EPOCH + 100 * SAMPLE_ACTIVITY_INTERVAL_MS).toISOString())

    const page = await gateway.queryAuditTrail(ORG, { since: newest.date, limit: 2000 })
    expect(page.map((e) => e.id)).toEqual([newest.id])

    activityClock += 2 * SAMPLE_ACTIVITY_INTERVAL_MS
    const later = await gateway.queryAuditTrail(ORG, { since: newest.date, limit: 2000 })
    expect(later).toHaveLength(3)
    expect(new Set(later.map((e) => e.id)).size).toBe(3)

    // The base sample listing is left unchanged.
    expect(await base.queryAuditTrail(ORG, { since: null, limit: 1 })).toEqual([])
  })
})

describe('SampleOrgTracker', () => {
  it('commits simulated syncs to the sample repository without starting sf (R15.3)', async () => {
    const saved = await tracker.saveSettings(envId, { enabled: true, intervalMinutes: 5, selection: SELECTION })
    expect(saved.ok).toBe(true)
    await tracker.idle()

    const [initial] = await storage.orgSyncs.listRecent(envId)
    expect(initial).toMatchObject({ kind: 'initial', status: 'succeeded' })
    expect(initial.changedCount).toBeGreaterThan(0)
    expect(initial.commitSha).toMatch(/^[0-9a-f]{40}$/)

    // Nothing happened in the org since: no commit.
    const quiet = await tracker.runSync(envId, 'scheduled')
    expect(quiet).toMatchObject({ ok: true, value: { status: 'succeeded', commitSha: null } })

    // One simulated edit later, the scheduler's runSync commits it.
    activityClock += SAMPLE_ACTIVITY_INTERVAL_MS
    const edited = await tracker.runSync(envId, 'scheduled')
    expect(edited.ok).toBe(true)
    if (!edited.ok) return
    expect(edited.value).toMatchObject({ status: 'succeeded', changedCount: 1, errorMessage: null })
    expect(edited.value.commitSha).toMatch(/^[0-9a-f]{40}$/)

    const repo = createHistoryRepository({ baseDir: orgHistoryBaseDir(dataDir, 'sample') })
    const [head] = await repo.log(envId, { maxCount: 1 })
    expect(head.sha).toBe(edited.value.commitSha)
    expect(head.subject).toBe('Sync DEV: 1 changed, 0 deleted')

    const rows = await storage.trackedComponents.list(envId)
    const changedRow = rows.find((row) => row.lastCommit === edited.value.commitSha)!
    const files = await tracker.readComponent(envId, changedRow.changeId)
    expect([...files!.values()].join('\n')).toMatch(/Sample edit \d+ by /)
    expect((await tracker.history(envId, changedRow.changeId)).length).toBeGreaterThanOrEqual(1)

    // The sample repository is separate from the cli one.
    expect((await stat(path.join(dataDir, 'org-history-sample'))).isDirectory()).toBe(true)
    await expect(stat(path.join(dataDir, 'org-history'))).rejects.toThrow()

    // git ran for the History_Repository; sf never did.
    expect(spawnSpy.calls.length).toBeGreaterThan(0)
    expect(spawnSpy.calls.filter((call) => isSfCommand(call.command, call.args))).toEqual([])
  }, 60_000)
})
