/**
 * TrackerScheduler under the Monitor_Lease, with fake timers and memory storage (R9.7, R10.1).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createLeaseKeeper, type LeaseKeeper } from '../deployments/monitor-lease'
import type { JobMonitor } from '../deployments/job-monitor'
import { MemoryStorage } from '../storage/memory'
import type { OrgSyncKind } from '../storage/types'
import {
  createTrackerScheduler,
  isDue,
  isSyncOwnerAlive,
  MAX_CONCURRENT_SYNCS,
  ORPHANED_SYNC_MESSAGE,
  ownerPid,
  SCHEDULER_TICK_MS,
  startTrackerScheduler,
  type TrackerScheduler,
} from './scheduler'
import type { OrgTracker } from './tracker'

const SELF = 'self-owner:4242'
const START = Date.parse('2026-03-01T00:00:00.000Z')
const SELECTION = { all: false, types: ['ApexClass'], components: [] }

type Deferred = { resolve: () => void; promise: Promise<void> }
function deferred(): Deferred {
  let resolve!: () => void
  const promise = new Promise<void>((r) => (resolve = r))
  return { resolve, promise }
}

/** A tracker whose Syncs write real org_syncs rows and finish when the test says so. */
function fakeTracker(storage: MemoryStorage) {
  const calls: { envId: string; kind: OrgSyncKind }[] = []
  const pending = new Map<string, Deferred>()
  const tracker: Pick<OrgTracker, 'runSync'> = {
    runSync: async (envId, kind) => {
      calls.push({ envId, kind })
      const sync = await storage.orgSyncs.start({ envId, kind, ownerId: SELF })
      const gate = deferred()
      pending.set(envId, gate)
      await gate.promise
      pending.delete(envId)
      const done = await storage.orgSyncs.finish(sync.id, {
        status: 'succeeded',
        changedCount: 0,
        deletedCount: 0,
        unmappedSections: [],
        commitSha: null,
        errorMessage: null,
      })
      return { ok: true, value: done ?? sync }
    },
  }
  return { tracker, calls, finish: (envId: string) => pending.get(envId)?.resolve() }
}

let storage: MemoryStorage

async function addEnv(label: string, settings: { enabled?: boolean; intervalMinutes?: number } = {}) {
  const env = await storage.environments.create({
    username: `${label.toLowerCase()}@example.com`,
    alias: label.toLowerCase(),
    label,
    orgType: 'sandbox',
    instanceUrl: null,
    mode: 'cli',
  })
  await storage.trackingSettings.save({
    envId: env.id,
    enabled: settings.enabled ?? true,
    intervalMinutes: settings.intervalMinutes ?? 15,
    selection: SELECTION,
  })
  return env.id
}

function keeper(ownerId: string, ownerKind: 'web' | 'mcp-stdio'): LeaseKeeper {
  return createLeaseKeeper({
    storage: () => storage,
    ownerKind,
    ownerId,
    startMonitor: () => ({}) as JobMonitor,
    stopMonitor: () => undefined,
    log: () => undefined,
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(START)
  storage = new MemoryStorage()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('isDue', () => {
  it('is due when on and never checked, or when the interval has passed (R10.1)', () => {
    const at = Date.parse('2026-03-01T00:15:00.000Z')
    expect(isDue({ enabled: true, intervalMinutes: 15, lastCheckAt: null }, at)).toBe(true)
    expect(isDue({ enabled: true, intervalMinutes: 15, lastCheckAt: '2026-03-01T00:00:00.000Z' }, at)).toBe(true)
    expect(isDue({ enabled: true, intervalMinutes: 15, lastCheckAt: '2026-03-01T00:00:00.001Z' }, at)).toBe(false)
    expect(isDue({ enabled: false, intervalMinutes: 15, lastCheckAt: null }, at)).toBe(false)
  })
})

describe('Sync owner liveness', () => {
  const kill = (alive: number[]) => (pid: number) => {
    if (alive.includes(pid)) return true
    throw Object.assign(new Error('no such process'), { code: 'ESRCH' })
  }

  it('reads the pid from the owner id', () => {
    expect(ownerPid('abc:123')).toBe(123)
    expect(ownerPid('abc')).toBeNull()
    expect(ownerPid(null)).toBeNull()
  })

  it('treats this process, and other live pids, as alive; null, unparseable, dead, and reused pids as dead', () => {
    const options = { pid: 4242, kill: kill([77]) }
    expect(isSyncOwnerAlive(SELF, SELF, options)).toBe(true)
    expect(isSyncOwnerAlive('other:77', SELF, options)).toBe(true)
    expect(isSyncOwnerAlive('other:78', SELF, options)).toBe(false)
    expect(isSyncOwnerAlive('earlier:4242', SELF, options)).toBe(false)
    expect(isSyncOwnerAlive('legacy-owner', SELF, options)).toBe(false)
    expect(isSyncOwnerAlive(null, SELF, options)).toBe(false)
  })
})

describe('TrackerScheduler', () => {
  it('runs only in the Monitor_Lease holder, at acquire and every 30 seconds for due Environments (R10.1)', async () => {
    const envId = await addEnv('DEV', { intervalMinutes: 5 })
    const web = keeper('web', 'web')
    const stdio = keeper('stdio', 'mcp-stdio')
    const webFake = fakeTracker(storage)
    const stdioFake = fakeTracker(storage)
    startTrackerScheduler(web, { storage: () => storage, tracker: () => webFake.tracker, ownerId: SELF, isOwnerAlive: () => true })
    startTrackerScheduler(stdio, { storage: () => storage, tracker: () => stdioFake.tracker, ownerId: SELF, isOwnerAlive: () => true })

    await web.start()
    await stdio.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(web.isOwner).toBe(true)
    expect(stdio.isOwner).toBe(false)
    expect(webFake.calls).toEqual([{ envId, kind: 'scheduled' }])
    expect((await storage.trackingSettings.get(envId))?.lastCheckAt).toBe(new Date(START).toISOString())

    webFake.finish(envId)
    // Not due again until 5 minutes after the check, though ticks run every 30 s.
    await vi.advanceTimersByTimeAsync(5 * 60_000 - SCHEDULER_TICK_MS)
    expect(webFake.calls).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(SCHEDULER_TICK_MS)
    expect(webFake.calls).toHaveLength(2)
    expect(stdioFake.calls).toEqual([])

    webFake.finish(envId)
    await web.release()
    await stdio.release()
  })

  it('runs at most 2 Syncs at once, oldest check first, and starts the rest on a later tick', async () => {
    const a = await addEnv('A')
    const b = await addEnv('B')
    const c = await addEnv('C')
    const off = await addEnv('OFF', { enabled: false })
    await storage.trackingSettings.setLastCheck(a, '2026-02-28T23:00:00.000Z')
    await storage.trackingSettings.setLastCheck(b, '2026-02-28T22:00:00.000Z')
    const fake = fakeTracker(storage)
    const scheduler: TrackerScheduler = createTrackerScheduler({
      storage: () => storage,
      tracker: () => fake.tracker,
      ownerId: SELF,
      isOwnerAlive: () => true,
    })

    expect(await scheduler.tick()).toEqual([c, b])
    expect(scheduler.running).toBe(MAX_CONCURRENT_SYNCS)
    expect(await scheduler.tick()).toEqual([])
    expect((await storage.trackingSettings.get(a))?.lastCheckAt).toBe('2026-02-28T23:00:00.000Z')

    fake.finish(c)
    await vi.advanceTimersByTimeAsync(0)
    expect(scheduler.running).toBe(1)
    expect(await scheduler.tick()).toEqual([a])
    expect(fake.calls.map((call) => call.envId)).not.toContain(off)

    fake.finish(a)
    fake.finish(b)
    await scheduler.idle()
    expect(scheduler.running).toBe(0)
  })

  it('skips an Environment with a running Sync and records the check (R9.7)', async () => {
    const envId = await addEnv('DEV')
    await storage.orgSyncs.start({ envId, kind: 'manual', ownerId: 'other:77' })
    const fake = fakeTracker(storage)
    const scheduler = createTrackerScheduler({ storage: () => storage, tracker: () => fake.tracker, ownerId: SELF, isOwnerAlive: () => true })

    expect(await scheduler.tick()).toEqual([])
    expect(fake.calls).toEqual([])
    expect((await storage.trackingSettings.get(envId))?.lastCheckAt).toBe(new Date(START).toISOString())
  })

  it('fails Syncs left running by a dead owner on its first run only, then schedules the Environment', async () => {
    const dead = await addEnv('DEAD')
    const live = await addEnv('LIVE')
    const orphan = await storage.orgSyncs.start({ envId: dead, kind: 'scheduled', ownerId: 'gone:78' })
    const kept = await storage.orgSyncs.start({ envId: live, kind: 'manual', ownerId: 'other:77' })
    const alive = new Set([SELF, 'other:77'])
    const fake = fakeTracker(storage)
    const scheduler = createTrackerScheduler({
      storage: () => storage,
      tracker: () => fake.tracker,
      ownerId: SELF,
      isOwnerAlive: (ownerId) => ownerId !== null && alive.has(ownerId),
    })

    await scheduler.run()
    expect(await storage.orgSyncs.get(orphan.id)).toMatchObject({ status: 'failed', errorMessage: ORPHANED_SYNC_MESSAGE })
    expect((await storage.orgSyncs.get(kept.id))?.status).toBe('running')
    expect(fake.calls).toEqual([{ envId: dead, kind: 'scheduled' }])

    // Later runs do not sweep again, even when an owner has since died.
    alive.delete('other:77')
    await scheduler.run()
    expect((await storage.orgSyncs.get(kept.id))?.status).toBe('running')

    fake.finish(dead)
    await scheduler.idle()
  })
})
