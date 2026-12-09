import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { OrgGateway } from '../salesforce'
import { MemoryStorage } from '../storage/memory'
import { createJobMonitor, TICK_INTERVAL_MS, type JobMonitor } from './job-monitor'
import {
  createLeaseKeeper,
  LEASE_CHECK_MS,
  LEASE_LOG_INTERVAL_MS,
  LEASE_RENEW_MS,
  LEASE_TTL_MS,
  startLeaseKeeper,
  stopLeaseKeeper,
  type LeaseKeeper,
  type LeaseKeeperDeps,
} from './monitor-lease'

/** Both processes share one machine clock (design: "Clocks"). */
let clockMs: number
let storage: MemoryStorage

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve))
}

/** Interval timers of one process, fired by hand. */
function fakeTimers() {
  let next = 0
  const active = new Map<number, { cb: () => void; ms: number }>()
  return {
    setInterval: (cb: () => void, ms: number) => {
      next += 1
      active.set(next, { cb, ms })
      return next
    },
    clearInterval: (handle: unknown) => void active.delete(handle as number),
    /** Fires every active timer with this period, then lets the async work settle. */
    async fire(ms: number) {
      for (const timer of [...active.values()]) if (timer.ms === ms) timer.cb()
      await flush()
    },
    /** The process is killed: nothing fires again and nothing is released. */
    kill: () => active.clear(),
    periods: () => [...active.values()].map((timer) => timer.ms),
  }
}

type Process = {
  keeper: LeaseKeeper
  timers: ReturnType<typeof fakeTimers>
  monitorStarts: number
  monitorStops: number
  logs: string[]
}

function processWith(ownerId: string, overrides: Partial<LeaseKeeperDeps> = {}): Process {
  const timers = fakeTimers()
  const proc: Process = { keeper: null as unknown as LeaseKeeper, timers, monitorStarts: 0, monitorStops: 0, logs: [] }
  const noop: JobMonitor = { start() {}, stop() {}, tick: async () => {}, running: true }
  proc.keeper = createLeaseKeeper({
    ownerKind: 'web',
    ownerId,
    pid: 1,
    storage: () => storage,
    now: () => clockMs,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    startMonitor: () => {
      proc.monitorStarts += 1
      return noop
    },
    stopMonitor: () => {
      proc.monitorStops += 1
    },
    log: (message) => void proc.logs.push(message),
    ...overrides,
  })
  return proc
}

/** Advances the shared clock by one lease period and fires both processes' lease timers. */
async function step(...procs: Process[]) {
  clockMs += LEASE_RENEW_MS
  for (const proc of procs) await proc.timers.fire(LEASE_RENEW_MS)
}

beforeEach(() => {
  clockMs = Date.parse('2026-05-04T12:00:00.000Z')
  storage = new MemoryStorage({ now: () => new Date(clockMs) })
})

afterEach(async () => {
  await stopLeaseKeeper()
})

describe('LeaseKeeper', () => {
  it('uses the periods from the design (R4.5, R4.6)', () => {
    expect([LEASE_RENEW_MS, LEASE_TTL_MS, LEASE_CHECK_MS]).toEqual([5_000, 15_000, 5_000])
  })

  it('has one owner, and a standby takes over within 20 s of a killed owner’s last renew (R4.3, R4.5, R4.6)', async () => {
    const web = processWith('web')
    const stdio = processWith('stdio', { ownerKind: 'mcp-stdio' })
    await web.keeper.start()
    clockMs += 1_000
    await stdio.keeper.start()
    expect(web.keeper.isOwner).toBe(true)
    expect(stdio.keeper.isOwner).toBe(false)
    expect(web.monitorStarts).toBe(1)
    expect(stdio.monitorStarts).toBe(0)

    // The owner renews while the standby checks; nothing changes hands.
    await step(web, stdio)
    await step(web, stdio)
    expect(web.keeper.isOwner).toBe(true)
    expect(stdio.keeper.isOwner).toBe(false)

    const lastRenew = clockMs
    web.timers.kill()
    while (!stdio.keeper.isOwner) {
      await step(stdio)
      if (clockMs - lastRenew < LEASE_TTL_MS) expect(stdio.keeper.isOwner).toBe(false)
    }
    expect(clockMs - lastRenew).toBeGreaterThanOrEqual(LEASE_TTL_MS)
    expect(clockMs - lastRenew).toBeLessThanOrEqual(LEASE_TTL_MS + LEASE_CHECK_MS)
    expect(stdio.monitorStarts).toBe(1)
    expect(await storage.monitorLease.get()).toMatchObject({ ownerId: 'stdio', ownerKind: 'mcp-stdio' })
  })

  it('releases on shutdown: stops the monitor and duties, deletes the row, and a standby takes over at its next check (R4.7)', async () => {
    const web = processWith('web')
    const stdio = processWith('stdio')
    await web.keeper.start()
    await stdio.keeper.start()
    const runs: number[] = []
    web.keeper.whileOwner('sweep', 60_000, () => void runs.push(clockMs))
    await flush()
    expect(runs).toHaveLength(1)

    await web.keeper.release()
    await web.keeper.release()
    expect(web.keeper.isOwner).toBe(false)
    expect(web.monitorStops).toBe(1)
    expect(web.timers.periods()).toEqual([])
    expect(await storage.monitorLease.get()).toBeNull()

    await step(stdio)
    expect(stdio.keeper.isOwner).toBe(true)
    expect(stdio.monitorStarts).toBe(1)
    expect(runs).toHaveLength(1)
  })

  it('demotes a stalled owner by its own clock and stops the monitor before taking the lease again (R4.5)', async () => {
    const web = processWith('web')
    const stdio = processWith('stdio')
    await web.keeper.start()
    await stdio.keeper.start()

    // The web process's event loop stalls: its timers do not fire for 16 s.
    clockMs += 16_000
    expect(web.keeper.isOwner).toBe(false)
    await stdio.timers.fire(LEASE_CHECK_MS)
    expect(stdio.keeper.isOwner).toBe(true)

    await web.timers.fire(LEASE_RENEW_MS)
    expect(web.monitorStops).toBe(1)
    expect(web.keeper.isOwner).toBe(false)
    expect(web.monitorStarts).toBe(1)
    expect((await storage.monitorLease.get())?.ownerId).toBe('stdio')
  })

  it('treats a failed renew as missed, logs it at most once a minute, and demotes once the TTL passes', async () => {
    let failing = false
    const flaky = new Proxy(storage, {
      get(target, prop, receiver) {
        if (prop !== 'monitorLease') return Reflect.get(target, prop, receiver)
        return {
          ...target.monitorLease,
          acquireOrRenew: async (input: Parameters<MemoryStorage['monitorLease']['acquireOrRenew']>[0]) => {
            if (failing) throw new Error('database is locked')
            return target.monitorLease.acquireOrRenew(input)
          },
        }
      },
    })
    const web = processWith('web', { storage: () => flaky })
    await web.keeper.start()
    failing = true
    await step(web)
    await step(web)
    expect(web.keeper.isOwner).toBe(true)
    await step(web)
    expect(web.keeper.isOwner).toBe(false)
    expect(web.monitorStops).toBe(1)
    expect(web.logs).toEqual(['Could not renew the monitor lease.'])

    for (let elapsed = 0; elapsed < LEASE_LOG_INTERVAL_MS; elapsed += LEASE_RENEW_MS) await step(web)
    expect(web.logs).toEqual(['Could not renew the monitor lease.', 'Could not check the monitor lease.'])

    failing = false
    await step(web)
    expect(web.keeper.isOwner).toBe(true)
    expect(web.monitorStarts).toBe(2)
  })

  it('runs whileOwner duties at acquire and on each interval only while owner', async () => {
    const web = processWith('web')
    const stdio = processWith('stdio')
    const runs: string[] = []
    stdio.keeper.whileOwner('approvals', 60_000, () => void runs.push('approvals'))
    await web.keeper.start()
    await stdio.keeper.start()
    await stdio.timers.fire(60_000)
    expect(runs).toEqual([])

    await web.keeper.release()
    await step(stdio)
    expect(runs).toEqual(['approvals'])
    await stdio.timers.fire(60_000)
    expect(runs).toEqual(['approvals', 'approvals'])

    const remove = stdio.keeper.whileOwner('jobs', 30_000, () => void runs.push('jobs'))
    await flush()
    expect(runs.at(-1)).toBe('jobs')
    remove()
    expect(stdio.timers.periods()).not.toContain(30_000)

    await stdio.keeper.release()
    expect(stdio.timers.periods()).toEqual([])
  })

  it('tracks a job written by a non-owner on the owner’s next tick, and a standby never polls (R4.8)', async () => {
    const reports: string[] = []
    const gateway = {
      report: async (input: { jobId: string }) => {
        reports.push(input.jobId)
        throw new Error('offline')
      },
    } as unknown as OrgGateway
    const monitorTimers = fakeTimers()
    let monitor: JobMonitor | null = null
    const ownerDeps = (proc: () => LeaseKeeper): Partial<LeaseKeeperDeps> => ({
      startMonitor: () => {
        monitor = createJobMonitor({
          storage: () => storage,
          gateway: async () => gateway,
          now: () => clockMs,
          dataDir: () => '/unused',
          setInterval: monitorTimers.setInterval,
          clearInterval: monitorTimers.clearInterval,
          log: () => undefined,
          shouldTick: () => proc().isOwner,
        })
        monitor.start()
        return monitor
      },
      stopMonitor: () => monitor?.stop(),
    })
    const web: Process = processWith('web', ownerDeps(() => web.keeper))
    const stdio = processWith('stdio')
    await web.keeper.start()
    await stdio.keeper.start()

    // The stdio process (not the owner) starts a job: it only writes storage.
    const env = (alias: string) =>
      storage.environments.create({ username: `${alias}@opendeploy.sample`, alias, label: alias, orgType: 'sandbox', instanceUrl: null, mode: 'sample' })
    const source = await env('dev')
    const target = await env('qa')
    const deployment = await storage.deployments.create({
      mode: 'sample',
      name: 'Release',
      sourceEnvId: source.id,
      targetEnvId: target.id,
      sourceUsername: source.username,
      targetUsername: target.username,
      sourceLabel: source.label,
      targetLabel: target.label,
      targetOrgType: target.orgType,
      selectionHash: 'hash',
    })
    await storage.deployments.queue(deployment.id)
    await storage.deployments.markRunning(deployment.id, new Date(clockMs).toISOString())
    await storage.deployments.recordJob(deployment.id, 'deploy', 'job-from-stdio')

    clockMs += TICK_INTERVAL_MS
    await monitorTimers.fire(TICK_INTERVAL_MS)
    expect(reports).toEqual(['job-from-stdio'])
    expect(stdio.monitorStarts).toBe(0)

    // A stalled owner's tick does nothing, even before its keeper runs again.
    clockMs += LEASE_TTL_MS
    await monitorTimers.fire(TICK_INTERVAL_MS)
    expect(reports).toEqual(['job-from-stdio'])
  })

  it('startLeaseKeeper keeps one keeper per process', async () => {
    const deps: LeaseKeeperDeps = { ownerKind: 'web', storage: () => storage, startMonitor: () => ({ start() {}, stop() {}, tick: async () => {}, running: true }), stopMonitor: () => undefined }
    const first = await startLeaseKeeper(deps)
    const second = await startLeaseKeeper({ ...deps, ownerKind: 'mcp-stdio' })
    expect(second).toBe(first)
    expect(first.isOwner).toBe(true)
    await stopLeaseKeeper()
    expect(await storage.monitorLease.get()).toBeNull()
  })
})
