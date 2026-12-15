// Monitor_Lease (R4.3 to R4.8): at most one process runs the Job_Monitor.
//
// Every process that may run the Job_Monitor (the Web_App and `opendeploy mcp`)
// runs one LeaseKeeper. The keeper holds a single row in storage
// (`monitorLease.acquireOrRenew`, one atomic upsert that succeeds when the row
// is free, expired, or already ours):
//
// - Standby: try to acquire at start and every LEASE_CHECK_MS. On success,
//   become owner and start the Job_Monitor, the OrgOperationMonitor, and
//   every `whileOwner` duty.
// - Owner: renew every LEASE_RENEW_MS (expiry LEASE_TTL_MS). A renew that
//   another process won demotes this one.
// - Stalls: the keeper records `lastRenewOkAt` from its own clock. Once
//   `now - lastRenewOkAt >= LEASE_TTL_MS`, `isOwner` reads false at once (the
//   Job_Monitor tick and the duties check it), and the next cycle calls
//   `stopMonitor()`, demotes, and tries a normal acquire.
// - Release: stop the timer, the duties and the monitor, then delete our row.
//
// A failed or busy database call counts as a missed renew. It is logged at
// most once per minute and the keeper keeps trying.

import { randomUUID } from 'node:crypto'

import { getStorage, type Storage } from '../storage'
import { startMigrationExecutor, stopMigrationExecutor } from '../data-migration/executor'
import { startOrgOperationMonitor, stopOrgOperationMonitor } from '../orgs/operation-monitor'
import { startJobMonitor, stopJobMonitor, type JobMonitor } from './job-monitor'

/** R4.5: the owner renews at least this often. */
export const LEASE_RENEW_MS = 5_000
/** R4.5: a lease not renewed for this long has expired. */
export const LEASE_TTL_MS = 15_000
/** R4.6: a non-owner checks the lease this often. */
export const LEASE_CHECK_MS = 5_000
/** A failing renew or check is logged at most once in this interval. */
export const LEASE_LOG_INTERVAL_MS = 60_000

export type MonitorLeaseRecord = {
  /** Random per process start, not the pid. */
  ownerId: string
  ownerKind: 'web' | 'mcp-stdio'
  pid: number
  /** Epoch milliseconds. */
  acquiredAt: number
  renewedAt: number
  expiresAt: number
}

export interface LeaseKeeper {
  /** Tries to take the lease now, then starts the periodic check. Idempotent. */
  start(): Promise<void>
  /** True while this process owns an unexpired lease (by its own clock). */
  readonly isOwner: boolean
  /** Stops the timer, stops the Job_Monitor if owned, and releases the lease. Idempotent. */
  release(): Promise<void>
  /**
   * Registers a duty that runs only while this process owns the lease: once
   * when the lease is acquired (or at once if it is already held), then every
   * `intervalMs`. It stops on demotion or release. Registering a name again
   * replaces the earlier duty. Returns a function that removes the duty.
   */
  whileOwner(name: string, intervalMs: number, fn: () => void | Promise<void>): () => void
  readonly ownerId: string
}

export type LeaseKeeperDeps = {
  storage?: () => Storage
  ownerKind: 'web' | 'mcp-stdio'
  /** Milliseconds since the epoch. Defaults to `Date.now`. */
  now?: () => number
  setInterval?: (cb: () => void, ms: number) => unknown
  clearInterval?: (h: unknown) => void
  /** Defaults to `startJobMonitor` and `startOrgOperationMonitor`, with ticks gated on `isOwner`. */
  startMonitor?: () => JobMonitor
  /** Defaults to `stopJobMonitor` and `stopOrgOperationMonitor`. */
  stopMonitor?: () => void
  /** Defaults to `crypto.randomUUID()`. */
  ownerId?: string
  /** Defaults to `process.pid`. */
  pid?: number
  /** Where failures are logged. Defaults to `console.error` (stderr). */
  log?: (message: string, error?: unknown) => void
}

type Duty = {
  intervalMs: number
  fn: () => void | Promise<void>
  handle: unknown
  running: boolean
}

export function createLeaseKeeper(deps: LeaseKeeperDeps): LeaseKeeper {
  const storage = deps.storage ?? getStorage
  const now = deps.now ?? Date.now
  const startTimer = deps.setInterval ?? ((cb, ms) => setInterval(cb, ms))
  const stopTimer = deps.clearInterval ?? ((h) => clearInterval(h as ReturnType<typeof setInterval>))
  const ownerId = deps.ownerId ?? randomUUID()
  const pid = deps.pid ?? process.pid
  const log = deps.log ?? ((message, error) => console.error(`[monitor-lease] ${message}`, error ?? ''))
  // The OrgOperationMonitor (org-lifecycle R12.6) and the MigrationExecutor
  // (bulk-data-migration R7.4, R8.5) run next to the Job_Monitor with the same lease gate.
  const startMonitor =
    deps.startMonitor ??
    (() => {
      const gated = { ...(deps.storage ? { storage: deps.storage } : {}), shouldTick: () => keeper.isOwner }
      startOrgOperationMonitor(gated)
      startMigrationExecutor(gated)
      return startJobMonitor(gated)
    })
  const stopMonitor =
    deps.stopMonitor ??
    (() => {
      stopJobMonitor()
      stopOrgOperationMonitor()
      stopMigrationExecutor()
    })

  const duties = new Map<string, Duty>()
  let owner = false
  let lastRenewOkAt = Number.NEGATIVE_INFINITY
  let timer: unknown = null
  let starting: Promise<void> | null = null
  let releasing: Promise<void> | null = null
  let inFlight: Promise<void> | null = null
  let lastLogAt = Number.NEGATIVE_INFINITY

  function unref(handle: unknown): void {
    ;(handle as { unref?: () => void } | null)?.unref?.()
  }

  function logLimited(message: string, error?: unknown): void {
    const at = now()
    if (at - lastLogAt < LEASE_LOG_INTERVAL_MS) return
    lastLogAt = at
    log(message, error)
  }

  function leaseFresh(): boolean {
    return owner && now() - lastRenewOkAt < LEASE_TTL_MS
  }

  function runDuty(name: string, duty: Duty): void {
    if (duty.running || !leaseFresh() || duties.get(name) !== duty) return
    duty.running = true
    Promise.resolve()
      .then(duty.fn)
      .catch((error) => log(`The ${name} duty failed.`, error))
      .finally(() => {
        duty.running = false
      })
  }

  function startDuty(name: string, duty: Duty): void {
    if (duty.handle !== null) return
    duty.handle = startTimer(() => runDuty(name, duty), duty.intervalMs)
    unref(duty.handle)
    runDuty(name, duty)
  }

  function stopDuty(duty: Duty): void {
    if (duty.handle === null) return
    stopTimer(duty.handle)
    duty.handle = null
  }

  function promote(): void {
    owner = true
    try {
      startMonitor()
    } catch (error) {
      log('Could not start the Job_Monitor.', error)
    }
    for (const [name, duty] of duties) startDuty(name, duty)
  }

  function demote(): void {
    if (!owner) return
    owner = false
    for (const duty of duties.values()) stopDuty(duty)
    try {
      stopMonitor()
    } catch (error) {
      log('Could not stop the Job_Monitor.', error)
    }
  }

  /** One acquire, renew, or check. Throws only when `rethrow` is set (the first acquire). */
  async function cycle(rethrow: boolean): Promise<void> {
    if (releasing) return
    // Stalled loop: our own clock says the lease lapsed, so stop before anyone else can start.
    if (owner && !leaseFresh()) demote()
    const at = now()
    let acquired: boolean
    try {
      acquired = await storage().monitorLease.acquireOrRenew({ ownerId, ownerKind: deps.ownerKind, pid, now: at, ttlMs: LEASE_TTL_MS })
    } catch (error) {
      if (rethrow) throw error
      logLimited(owner ? 'Could not renew the monitor lease.' : 'Could not check the monitor lease.', error)
      if (owner && !leaseFresh()) demote()
      return
    }
    if (releasing) return
    if (acquired) {
      lastRenewOkAt = at
      if (!owner) promote()
      // A renew that took longer than the TTL is already stale by our clock.
      else if (!leaseFresh()) demote()
    } else {
      demote()
    }
  }

  function runCycle(): Promise<void> {
    inFlight ??= cycle(false).finally(() => {
      inFlight = null
    })
    return inFlight
  }

  const keeper: LeaseKeeper = {
    ownerId,
    get isOwner() {
      return leaseFresh()
    },
    start() {
      if (releasing) return Promise.resolve()
      starting ??= (async () => {
        const first = cycle(true)
        inFlight = first.catch(() => undefined).finally(() => {
          inFlight = null
        })
        await first
        if (releasing || timer !== null) return
        timer = startTimer(() => void runCycle(), Math.min(LEASE_RENEW_MS, LEASE_CHECK_MS))
        unref(timer)
      })().catch((error) => {
        starting = null
        throw error
      })
      return starting
    },
    release() {
      releasing ??= (async () => {
        if (timer !== null) {
          stopTimer(timer)
          timer = null
        }
        await inFlight
        demote()
        for (const duty of duties.values()) stopDuty(duty)
        try {
          await storage().monitorLease.release(ownerId)
        } catch (error) {
          log('Could not release the monitor lease.', error)
        }
      })()
      return releasing
    },
    whileOwner(name, intervalMs, fn) {
      const previous = duties.get(name)
      if (previous) stopDuty(previous)
      const duty: Duty = { intervalMs, fn, handle: null, running: false }
      duties.set(name, duty)
      if (owner && !releasing) startDuty(name, duty)
      return () => {
        if (duties.get(name) !== duty) return
        stopDuty(duty)
        duties.delete(name)
      }
    },
  }
  return keeper
}

// --- Process-wide keeper -----------------------------------------------------

const KEEPER_KEY = Symbol.for('opendeploy.leaseKeeper')
type KeeperHolder = { [KEEPER_KEY]?: LeaseKeeper }
const holder = globalThis as KeeperHolder

/**
 * Starts the process-wide LeaseKeeper, or returns the one already started, so
 * Next.js hot reloads do not start a second keeper (or a second ownerId) in
 * one process. Rejects when the first acquire cannot reach the database.
 */
export async function startLeaseKeeper(deps: LeaseKeeperDeps): Promise<LeaseKeeper> {
  let keeper = holder[KEEPER_KEY]
  if (!keeper) {
    keeper = createLeaseKeeper(deps)
    holder[KEEPER_KEY] = keeper
  }
  try {
    await keeper.start()
  } catch (error) {
    if (holder[KEEPER_KEY] === keeper) delete holder[KEEPER_KEY]
    await keeper.release().catch(() => undefined)
    throw error
  }
  return keeper
}

/** Releases and forgets the process-wide LeaseKeeper (shutdown and tests). */
export async function stopLeaseKeeper(): Promise<void> {
  const keeper = holder[KEEPER_KEY]
  delete holder[KEEPER_KEY]
  await keeper?.release()
}
