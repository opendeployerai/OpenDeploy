/**
 * TrackerScheduler (design "Org_Tracker", Scheduling; R9.7, R10.1).
 *
 * Runs only in the Monitor_Lease holder, as a `keeper.whileOwner` duty: once
 * when the lease is acquired, then every SCHEDULER_TICK_MS (30 s).
 *
 * - The first run after the scheduler starts is the startup sweep: every
 *   `running` Sync whose owner process is not alive is marked failed, so the
 *   one-running-Sync-per-Environment rule (R9.7) does not block that
 *   Environment forever after a crash.
 * - Each tick starts Syncs for due Environments: tracking on and
 *   `lastCheckAt` null or `lastCheckAt + intervalMinutes <= now` (R10.1).
 *   Due Environments are taken oldest check first, at most
 *   MAX_CONCURRENT_SYNCS run at once, and an Environment that already has a
 *   running Sync is skipped (its check counts as done). Starting a Sync records
 *   `lastCheckAt`. The tick does not wait for the Syncs it starts.
 *
 * Sync owner ids are `<random uuid>:<pid>`, one per process
 * (`processSyncOwnerId`). An owner is alive when it is this process, or when
 * its pid names a live process other than this one (both processes share one
 * machine, as for the Monitor_Lease).
 */

import { randomUUID } from 'node:crypto'

import type { LeaseKeeper } from '../deployments/monitor-lease'
import { isProcessAlive } from '../desktop/parent-watch'
import type { OrgSync, Storage } from '../storage/types'
import type { OrgTracker } from './tracker'

/** How often the lease holder looks for due Environments. */
export const SCHEDULER_TICK_MS = 30_000
/** At most this many scheduled Syncs run at once. */
export const MAX_CONCURRENT_SYNCS = 2
/** The `whileOwner` duty name. */
export const TRACKER_SCHEDULER_DUTY = 'org-tracker-scheduler'
/** The error recorded on a Sync failed by the startup sweep. */
export const ORPHANED_SYNC_MESSAGE = 'The process running this Sync stopped before it finished.'

/* ----------------------------------------------------------- owner ids */

const OWNER_KEY = Symbol.for('opendeploy.orgSyncOwnerId')
type OwnerHolder = { [OWNER_KEY]?: string }

/** This process's Sync owner id, `<uuid>:<pid>`. Stable across hot reloads. */
export function processSyncOwnerId(): string {
  const holder = globalThis as OwnerHolder
  return (holder[OWNER_KEY] ??= `${randomUUID()}:${process.pid}`)
}

/** The pid encoded in a Sync owner id, or null. */
export function ownerPid(ownerId: string | null): number | null {
  if (!ownerId) return null
  const match = /:(\d+)$/.exec(ownerId)
  if (!match) return null
  const pid = Number(match[1])
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null
}

/**
 * True when the process that owns a Sync is still running. A null or
 * unparseable owner, or another owner id with this process's pid (an earlier
 * process whose pid was reused by this one), is dead.
 */
export function isSyncOwnerAlive(
  ownerId: string | null,
  self: string,
  options: { pid?: number; kill?: (pid: number, signal: 0) => unknown } = {},
): boolean {
  if (ownerId !== null && ownerId === self) return true
  const pid = ownerPid(ownerId)
  if (pid === null || pid === (options.pid ?? process.pid)) return false
  return isProcessAlive(options.kill ?? ((p, s) => process.kill(p, s)), pid)
}

/* ----------------------------------------------------------- scheduler */

export type TrackerSchedulerDeps = {
  storage: () => Storage
  /** The Org_Tracker; resolved on each tick that has work. */
  tracker: () => Pick<OrgTracker, 'runSync'> | Promise<Pick<OrgTracker, 'runSync'>>
  /** This process's Sync owner id; must be the one the tracker records. */
  ownerId: string
  /** Milliseconds since the epoch. Defaults to `Date.now`. */
  now?: () => number
  /** Defaults to `isSyncOwnerAlive(ownerId, deps.ownerId)`. */
  isOwnerAlive?: (ownerId: string | null) => boolean
  log?: (message: string, error?: unknown) => void
}

export interface TrackerScheduler {
  /** One scheduler run: the startup sweep on the first call, then due Environments. */
  run(): Promise<void>
  /** Fails running Syncs whose owner is dead. Returns how many were failed. */
  sweep(): Promise<number>
  /** Starts Syncs for due Environments. Returns the Environment ids started. */
  tick(): Promise<string[]>
  /** Resolves when no Sync this scheduler started is running. */
  idle(): Promise<void>
  /** Scheduled Syncs running now. */
  readonly running: number
}

export function isDue(
  settings: { enabled: boolean; intervalMinutes: number; lastCheckAt: string | null },
  now: number,
): boolean {
  if (!settings.enabled) return false
  if (settings.lastCheckAt === null) return true
  const last = Date.parse(settings.lastCheckAt)
  if (!Number.isFinite(last)) return true
  return last + settings.intervalMinutes * 60_000 <= now
}

export function createTrackerScheduler(deps: TrackerSchedulerDeps): TrackerScheduler {
  const now = deps.now ?? Date.now
  const alive = deps.isOwnerAlive ?? ((ownerId: string | null) => isSyncOwnerAlive(ownerId, deps.ownerId))
  const log = deps.log ?? ((message, error) => console.error(`[org-tracker] ${message}`, error ?? ''))
  /** Scheduled Syncs in flight, by Environment. */
  const inFlight = new Map<string, Promise<void>>()
  let swept = false

  async function sweep(): Promise<number> {
    const storage = deps.storage()
    let failed = 0
    for (const sync of await storage.orgSyncs.listRunning()) {
      if (alive(sync.ownerId)) continue
      const done = await storage.orgSyncs.finish(sync.id, {
        status: 'failed',
        changedCount: 0,
        deletedCount: 0,
        unmappedSections: [],
        commitSha: null,
        errorMessage: ORPHANED_SYNC_MESSAGE,
      })
      if (done) failed++
    }
    return failed
  }

  function launch(envId: string, tracker: Pick<OrgTracker, 'runSync'>): void {
    const run = (async () => {
      try {
        const result = await tracker.runSync(envId, 'scheduled')
        if (!result.ok && result.error.code !== 'sync_in_progress' && result.error.code !== 'tracking_off') {
          log(`The scheduled Sync of environment ${envId} did not start: ${result.error.message}`)
        }
      } catch (error) {
        log(`The scheduled Sync of environment ${envId} failed.`, error)
      }
    })()
    inFlight.set(envId, run)
    void run.finally(() => {
      if (inFlight.get(envId) === run) inFlight.delete(envId)
    })
  }

  async function tick(): Promise<string[]> {
    const storage = deps.storage()
    const at = now()
    const due = (await storage.trackingSettings.list())
      .filter((settings) => isDue(settings, at) && !inFlight.has(settings.envId))
      .sort((a, b) => {
        // Never checked first, then the oldest check; env id breaks ties.
        const la = a.lastCheckAt === null ? Number.NEGATIVE_INFINITY : Date.parse(a.lastCheckAt)
        const lb = b.lastCheckAt === null ? Number.NEGATIVE_INFINITY : Date.parse(b.lastCheckAt)
        return la - lb || (a.envId < b.envId ? -1 : a.envId > b.envId ? 1 : 0)
      })
    const started: string[] = []
    if (due.length === 0) return started
    let tracker: Pick<OrgTracker, 'runSync'> | null = null
    const checkedAt = new Date(at).toISOString()
    for (const settings of due) {
      if (inFlight.size >= MAX_CONCURRENT_SYNCS) break
      const running: OrgSync | null = await storage.orgSyncs.running(settings.envId)
      if (running) {
        // One Sync per Environment (R9.7): the running one counts as this check.
        await storage.trackingSettings.setLastCheck(settings.envId, checkedAt)
        continue
      }
      tracker ??= await deps.tracker()
      await storage.trackingSettings.setLastCheck(settings.envId, checkedAt)
      launch(settings.envId, tracker)
      started.push(settings.envId)
    }
    return started
  }

  return {
    async run() {
      if (!swept) {
        swept = true
        try {
          await sweep()
        } catch (error) {
          swept = false
          log('The startup sweep of running Syncs failed.', error)
        }
      }
      await tick()
    },
    sweep,
    tick,
    async idle() {
      while (inFlight.size > 0) await Promise.all([...inFlight.values()])
    },
    get running() {
      return inFlight.size
    },
  }
}

/**
 * Registers the scheduler as a lease-owner duty. Returns a function that
 * removes the duty; Syncs already started keep running to the end.
 */
export function startTrackerScheduler(
  keeper: Pick<LeaseKeeper, 'whileOwner'>,
  deps: TrackerSchedulerDeps,
): { scheduler: TrackerScheduler; stop: () => void } {
  const scheduler = createTrackerScheduler(deps)
  const stop = keeper.whileOwner(TRACKER_SCHEDULER_DUTY, SCHEDULER_TICK_MS, () => scheduler.run())
  return { scheduler, stop }
}
