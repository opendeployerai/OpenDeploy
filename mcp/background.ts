// The agent background services, run by every process that serves agents: the
// Web_App (`lib/startup.ts`) and `opendeploy mcp` (`mcp/stdio.ts`).
//
// - Approval expiry sweep and Agent_Job stale sweep: lease-owner duties
//   (`keeper.whileOwner`), so only the Monitor_Lease owner runs them (R7.13,
//   R16.7). Each runs once when the lease is acquired, then on its interval.
// - TrackerScheduler (R9.7, R10.1): also a lease-owner duty, every 30 s; its
//   first run fails Syncs left running by a dead process.
// - Audit retention sweep (R23.6): at start and every 24 h in every process.
//   Deleting is idempotent, so no lease is needed.
// - The change detector (R22.4): the process-wide detector, started here so
//   it polls the change feed from start-up.
//
// The MCP services are loaded on the first sweep run, so a Web_App start does
// not build them. After `stop`, a sweep whose services were still loading does
// nothing.
//
// This module must stay free of `lib/api/*` and `next/*` (cli/build.test.ts).

import type { LeaseKeeper } from '@/lib/deployments/monitor-lease'
import { processSyncOwnerId, startTrackerScheduler } from '@/lib/org-history/scheduler'
import type { OrgTracker } from '@/lib/org-history/tracker'
import type { OrgSourceMode, Storage } from '@/lib/storage/types'
import type { ApprovalService } from './approvals/service'
import { startApprovalSweep } from './approvals/sweep'
import { AuditRetentionSweep, DAY_MS } from './audit'
import type { AgentJobService } from './jobs/service'
import { startJobSweep } from './jobs/sweep'
import type { ChangeDetector } from './subscriptions'

/** R23.6: the retention sweep runs this often while the process runs. */
export const RETENTION_SWEEP_INTERVAL_MS = DAY_MS

export type BackgroundTimers = {
  setInterval(fn: () => void, ms: number): unknown
  clearInterval(handle: unknown): void
}

export type AgentBackgroundDeps = {
  keeper: Pick<LeaseKeeper, 'whileOwner'>
  storage: Storage
  mode?: () => OrgSourceMode
  /** Epoch milliseconds. Defaults to `Date.now`. */
  now?: () => number
  timers?: BackgroundTimers
  /** Defaults to the process-wide MCP approval service, loaded on the first run. */
  approvals?: Pick<ApprovalService, 'expireDue'>
  /** Defaults to the process-wide MCP job service, loaded on the first run. */
  jobs?: Pick<AgentJobService, 'sweep'>
  /** Defaults to the process change detector. `null` starts none. */
  detector?: Pick<ChangeDetector, 'start' | 'stop'> | null
  /**
   * The Org_Tracker the TrackerScheduler starts Syncs on. Defaults to the
   * process-wide tracker, loaded on the first Sync. `null` starts no scheduler.
   */
  orgTracker?: Pick<OrgTracker, 'runSync'> | null
  /** Defaults to an AuditRetentionSweep on `storage`. */
  retention?: Pick<AuditRetentionSweep, 'run'>
  stderr?: (line: string) => void
}

export type AgentBackground = {
  /** The retention sweep run at start; settles when it has finished (it never rejects). */
  readonly initialRetention: Promise<void>
  /** Removes the sweep duties, stops the retention timer and the change detector. Idempotent. */
  stop(): void
}

const defaultTimers: BackgroundTimers = {
  setInterval: (fn, ms) => {
    const handle = setInterval(fn, ms)
    handle.unref?.()
    return handle
  },
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
}

const BACKGROUND_KEY = Symbol.for('opendeploy.agentBackground')
type BackgroundHolder = { [BACKGROUND_KEY]?: AgentBackground }
const holder = globalThis as BackgroundHolder

/**
 * Starts the agent background services for this process. A background already
 * running in this process is stopped first, so there is never more than one
 * set of timers.
 */
export async function startAgentBackground(deps: AgentBackgroundDeps): Promise<AgentBackground> {
  holder[BACKGROUND_KEY]?.stop()
  const background = await createAgentBackground(deps)
  holder[BACKGROUND_KEY] = background
  return background
}

/** Stops and forgets this process's agent background services (shutdown and tests). */
export function stopAgentBackground(): void {
  const background = holder[BACKGROUND_KEY]
  delete holder[BACKGROUND_KEY]
  background?.stop()
}

async function createAgentBackground(deps: AgentBackgroundDeps): Promise<AgentBackground> {
  const { keeper, storage } = deps
  const now = deps.now ?? Date.now
  const timers = deps.timers ?? defaultTimers
  const stderr = deps.stderr ?? ((line: string) => void process.stderr.write(`${line}\n`))
  let stopped = false

  // Lease-owner sweeps (R7.13, R16.7). The services load on the first run.
  const loadServices = async () => (await import('./services')).getMcpServices()
  const approvals: Pick<ApprovalService, 'expireDue'> = deps.approvals ?? {
    expireDue: async () => {
      const services = await loadServices()
      return stopped ? 0 : services.approvals.expireDue()
    },
  }
  const jobs: Pick<AgentJobService, 'sweep'> = deps.jobs ?? {
    sweep: async () => {
      const services = await loadServices()
      return stopped ? 0 : services.jobs.sweep()
    },
  }
  const removeApprovalSweep = startApprovalSweep(keeper, approvals)
  const removeJobSweep = startJobSweep(keeper, jobs)

  // Org history scheduler (R9.7, R10.1): lease-owner duty; the tracker loads on the first Sync.
  const removeTrackerScheduler =
    deps.orgTracker === null
      ? () => undefined
      : startTrackerScheduler(keeper, {
          storage: () => storage,
          ownerId: processSyncOwnerId(),
          tracker: async () => deps.orgTracker ?? (await import('@/lib/org-history/service')).getOrgTracker(),
          log: (message, error) =>
            stderr(`[opendeploy] ${message}${error instanceof Error ? ` ${error.message}` : ''}`),
        }).stop

  // Audit retention (R23.6): at start, then every 24 h. `run` never throws.
  const retention = deps.retention ?? new AuditRetentionSweep({ storage, stderr })
  const runRetention = async (): Promise<void> => {
    if (stopped) return
    try {
      await retention.run(now())
    } catch (error) {
      stderr(`[opendeploy] retention sweep failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const initialRetention = runRetention()
  const retentionTimer = timers.setInterval(() => void runRetention(), RETENTION_SWEEP_INTERVAL_MS)

  // Change detector (R22.4).
  let detector: Pick<ChangeDetector, 'start' | 'stop'> | null
  if (deps.detector !== undefined) {
    detector = deps.detector
  } else {
    const [{ getProcessChangeDetector }, { isResourceVisible }] = await Promise.all([
      import('./subscriptions'),
      import('./resources'),
    ])
    const store = () => storage
    detector = getProcessChangeDetector({
      storage: store,
      visible: (uri) => isResourceVisible(uri, { storage: store, ...(deps.mode ? { mode: deps.mode } : {}) }),
      log: stderr,
    })
  }
  detector?.start()

  return {
    initialRetention,
    stop() {
      if (stopped) return
      stopped = true
      removeApprovalSweep()
      removeJobSweep()
      removeTrackerScheduler()
      timers.clearInterval(retentionTimer)
      detector?.stop()
    },
  }
}
