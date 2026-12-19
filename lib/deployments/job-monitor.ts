/**
 * Job_Monitor: polls running Deploy_Jobs and Check_Only_Validations and writes
 * their results to storage (Requirements 9.7, 10.4, 10.6, 10.7, 10.9, 10.10, 10.12).
 *
 * - A timer ticks every second. Each tick reads `storage.deployments.listRunning()`
 *   and calls `gateway.report()` for every job not polled in the last 5 seconds
 *   (Req 10.4). Because the jobs come from storage, a new monitor after a
 *   restart picks them up again (Req 10.10).
 * - Reports are mapped with `mapReport` and written with `recordProgress`,
 *   `finish`, or `finishValidation`.
 * - When a deployment reaches a Final_Status, `staging/<deploymentId>` is
 *   deleted (Req 10.12). When a validation finishes and its deployment is not
 *   running, the same folder is deleted; a running deployment still needs it
 *   and deletes it when it finishes.
 * - A failed report is retried with backoff. After 10 consecutive failures the
 *   deployment (or validation) is marked failed with the last error.
 *
 * One monitor runs per process: `startJobMonitor` keeps it on `globalThis`, so
 * Next.js hot reloads don't start a second copy.
 */

import { notifyDeploymentChanged } from '../approvals/hooks'
import { getConfig } from '../config'
import { DEPLOY_STEPS, VALIDATION_CANCELED_MESSAGE, type StepView } from '../deployment-types'
import { getOrgGateway, OrgGatewayError, type OrgGateway } from '../salesforce'
import { mapReport, type MappedReport } from '../salesforce/report'
import { removeStagingProject, stagingRoot } from '../salesforce/staging'
import { getStorage, type ComponentError, type Deployment, type Storage } from '../storage'
import { deployedObjectNames } from '../org-details/deployed-objects'
import { createOrgDetailService, getOrgDetailService, type OrgDetailService } from '../org-details/service'

/** How often the monitor looks for jobs to poll. */
export const TICK_INTERVAL_MS = 1000
/** A job is reported at most once in this interval (Req 10.4). */
export const POLL_INTERVAL_MS = 5000
/** Consecutive report failures after which the job is marked failed. */
export const MAX_REPORT_FAILURES = 10
/** Longest wait between retries of a failing report. */
export const MAX_BACKOFF_MS = 60_000

/** Wait before the next report after `failures` consecutive failures: 5s, 10s, 20s, 40s, then 60s. */
export function defaultBackoffMs(failures: number): number {
  return Math.min(POLL_INTERVAL_MS * 2 ** Math.max(0, failures - 1), MAX_BACKOFF_MS)
}

type TimerHandle = unknown

export type JobMonitorDeps = {
  storage?: () => Storage
  gateway?: () => Promise<OrgGateway>
  /** Milliseconds since the epoch. Defaults to `Date.now`. */
  now?: () => number
  /** Data_Directory holding the `staging` folder. Defaults to `config.dataDir`. */
  dataDir?: () => string
  setInterval?: (callback: () => void, ms: number) => TimerHandle
  clearInterval?: (handle: TimerHandle) => void
  backoffMs?: (failures: number) => number
  /** Called when a tick fails outside a single job (for example, storage is unreadable). */
  log?: (message: string, error: unknown) => void
  /**
   * A tick does nothing while this returns false. The LeaseKeeper passes
   * `() => lease.isOwner`, so a stalled owner stops writing once its own clock
   * says the Monitor_Lease lapsed (R4.5). Defaults to always true.
   */
  shouldTick?: () => boolean
  /**
   * Where Org_Details are stored; a successful deployment marks the target's
   * copies stale (org-metadata-cache R9.1, R9.2). With injected storage, a
   * service over that storage; otherwise `getOrgDetailService()`.
   */
  orgDetails?: () => OrgDetailService
}

type JobKind = 'deploy' | 'validation'

type Job = { kind: JobKind; deployment: Deployment; jobId: string }

type JobState = {
  /** Earliest time of the next report. */
  nextAttemptAt: number
  failures: number
}

export type JobMonitor = {
  /** Starts the one-second timer. Calling it again does nothing. */
  start(): void
  /** Stops the timer. A tick already running finishes. */
  stop(): void
  /** Runs one pass. Overlapping calls share the pass already running. */
  tick(): Promise<void>
  readonly running: boolean
}

function errorMessage(error: unknown): string {
  if (error instanceof OrgGatewayError) return error.error.message
  if (error instanceof Error && error.message) return error.message
  return String(error)
}

function messageError(problem: string): ComponentError {
  return { component: '', type: '', fileName: '', line: null, column: null, problem }
}

/** The stored steps (or the four pending steps) with the step where the job stopped marked failed. */
function stoppedSteps(progress: StepView[] | null): StepView[] {
  const steps: StepView[] =
    progress && progress.length > 0
      ? progress.map((step) => ({ ...step }))
      : DEPLOY_STEPS.map((label) => ({ label, state: 'pending' }))
  let index = steps.findIndex((step) => step.state === 'active')
  if (index < 0) index = steps.findIndex((step) => step.state !== 'done')
  if (index < 0) index = steps.length - 1
  steps[index] = { ...steps[index], state: 'failed' }
  return steps
}

function failureSummary(mapped: MappedReport): string {
  const parts: string[] = []
  if (mapped.errors.length > 0) {
    parts.push(`${mapped.errors.length} component error${mapped.errors.length === 1 ? '' : 's'}`)
  }
  if (mapped.testFailures.length > 0) {
    parts.push(`${mapped.testFailures.length} test failure${mapped.testFailures.length === 1 ? '' : 's'}`)
  }
  return parts.length > 0 ? `The deployment failed with ${parts.join(' and ')}.` : 'The deployment failed.'
}

/** The jobs a running list holds: a running deployment's Deploy_Job and a running validation. */
function jobsOf(deployments: Deployment[]): Job[] {
  const jobs: Job[] = []
  for (const deployment of deployments) {
    if (deployment.status === 'running' && deployment.deployJobId) {
      jobs.push({ kind: 'deploy', deployment, jobId: deployment.deployJobId })
    }
    if (deployment.validation.status === 'running' && deployment.validation.jobId) {
      jobs.push({ kind: 'validation', deployment, jobId: deployment.validation.jobId })
    }
  }
  return jobs
}

function keyOf(job: Job): string {
  return `${job.kind}:${job.deployment.id}:${job.jobId}`
}

export function createJobMonitor(deps: JobMonitorDeps = {}): JobMonitor {
  const storage = deps.storage ?? getStorage
  const gateway = deps.gateway ?? getOrgGateway
  const now = deps.now ?? Date.now
  const dataDir = deps.dataDir ?? (() => getConfig().dataDir)
  const startTimer = deps.setInterval ?? ((callback, ms) => setInterval(callback, ms))
  const stopTimer = deps.clearInterval ?? ((handle) => clearInterval(handle as ReturnType<typeof setInterval>))
  const backoffMs = deps.backoffMs ?? defaultBackoffMs
  const log = deps.log ?? ((message, error) => console.warn(`[job-monitor] ${message}`, error))
  const shouldTick = deps.shouldTick ?? (() => true)
  const orgDetails =
    deps.orgDetails ??
    (deps.storage !== undefined
      ? (() => {
          const service = createOrgDetailService({ store: () => storage().orgDetails })
          return () => service
        })()
      : getOrgDetailService)

  const states = new Map<string, JobState>()
  let timer: TimerHandle | null = null
  let pass: Promise<void> | null = null

  async function removeStaging(deploymentId: string): Promise<void> {
    await removeStagingProject(stagingRoot(dataDir()), deploymentId).catch(() => undefined)
  }

  /** True while the stored job is still the one being polled. */
  async function stillCurrent(job: Job): Promise<Deployment | null> {
    const latest = await storage().deployments.get(job.deployment.id)
    if (!latest) return null
    if (job.kind === 'deploy') {
      return latest.status === 'running' && latest.deployJobId === job.jobId ? latest : null
    }
    return latest.validation.status === 'running' && latest.validation.jobId === job.jobId ? latest : null
  }

  async function writeDeploy(job: Job, mapped: MappedReport, at: string): Promise<void> {
    const id = job.deployment.id
    if (mapped.outcome === 'running') {
      await storage().deployments.recordProgress(id, { steps: mapped.steps, polledAt: at })
      return
    }
    await storage().deployments.finish(id, {
      status: mapped.outcome,
      finishedAt: at,
      steps: mapped.steps,
      errors: mapped.errors,
      testFailures: mapped.testFailures,
      failureMessage: mapped.outcome === 'failed' ? failureSummary(mapped) : null,
    })
    await removeStaging(id)
    if (mapped.outcome === 'succeeded') await forgetTargetDetails(job.deployment)
  }

  /**
   * Marks the target's Change_Listing (every window), Object_List, and the
   * Object_Describes of the deployed objects stale (R9.1, R9.2). A failure
   * is logged and never changes the deployment's result.
   */
  async function forgetTargetDetails(deployment: Deployment): Promise<void> {
    const target = deployment.targetUsername
    try {
      const service = orgDetails()
      const objects = deployedObjectNames(deployment.changes.map((change) => change.id))
      const results = await Promise.allSettled([
        service.invalidate('change_listing', target),
        service.invalidate('object_list', target),
        ...objects.map((name) => service.invalidate('object_describe', target, name)),
      ])
      const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')
      if (failed) log('Could not mark stored org details stale after a deployment.', failed.reason)
    } catch (error) {
      log('Could not mark stored org details stale after a deployment.', error)
    }
  }

  async function writeValidation(job: Job, latest: Deployment, mapped: MappedReport, checkOnly: boolean, at: string): Promise<void> {
    const id = job.deployment.id
    if (mapped.outcome === 'running') {
      // A running deployment's own progress takes precedence over its validation's.
      if (latest.status !== 'running') {
        await storage().deployments.recordProgress(id, { steps: mapped.steps, polledAt: at })
      }
      return
    }
    const succeeded = mapped.outcome === 'succeeded'
    const errors =
      mapped.outcome === 'canceled' && mapped.errors.length === 0
        ? [messageError(VALIDATION_CANCELED_MESSAGE)]
        : mapped.errors
    await storage().deployments.finishValidation(id, {
      status: succeeded ? 'succeeded' : 'failed',
      finishedAt: at,
      // Quick deploy is offered only for successful check-only validations of production (Req 11.3).
      quickDeployEligible: succeeded && checkOnly && latest.targetOrgType === 'production',
      errors,
      testFailures: mapped.testFailures,
    })
    await notifyDeploymentChanged(id)
    await finishValidationStaging(id)
  }

  async function finishValidationStaging(id: string): Promise<void> {
    const after = await storage().deployments.get(id)
    if (after && after.status !== 'running') await removeStaging(id)
  }

  /** Marks the job failed with the last report error. */
  async function giveUp(job: Job, latest: Deployment, message: string, at: string): Promise<void> {
    const id = job.deployment.id
    if (job.kind === 'deploy') {
      await storage().deployments.finish(id, {
        status: 'failed',
        finishedAt: at,
        steps: stoppedSteps(latest.progress),
        errors: [],
        testFailures: [],
        failureMessage: message,
      })
      await removeStaging(id)
    } else {
      await storage().deployments.finishValidation(id, {
        status: 'failed',
        finishedAt: at,
        quickDeployEligible: false,
        errors: [messageError(message)],
        testFailures: [],
      })
      await notifyDeploymentChanged(id)
      await finishValidationStaging(id)
    }
  }

  async function poll(job: Job, state: JobState, at: number): Promise<void> {
    const polledAt = new Date(at).toISOString()
    let report
    try {
      report = await (await gateway()).report({ targetOrg: job.deployment.targetUsername, jobId: job.jobId })
    } catch (error) {
      state.failures += 1
      state.nextAttemptAt = at + Math.max(POLL_INTERVAL_MS, backoffMs(state.failures))
      if (state.failures >= MAX_REPORT_FAILURES) {
        const latest = await stillCurrent(job)
        if (latest) await giveUp(job, latest, errorMessage(error), polledAt)
        states.delete(keyOf(job))
      }
      return
    }
    state.failures = 0
    state.nextAttemptAt = at + POLL_INTERVAL_MS

    const latest = await stillCurrent(job)
    if (!latest) return
    const mapped = mapReport(report)
    if (job.kind === 'deploy') await writeDeploy(job, mapped, polledAt)
    else await writeValidation(job, latest, mapped, report.checkOnly === true, polledAt)
    if (mapped.outcome !== 'running') states.delete(keyOf(job))
  }

  async function runPass(): Promise<void> {
    const at = now()
    const jobs = jobsOf(await storage().deployments.listRunning())
    const seen = new Set<string>()
    const due: { job: Job; state: JobState }[] = []
    for (const job of jobs) {
      const key = keyOf(job)
      seen.add(key)
      let state = states.get(key)
      if (!state) {
        // After a restart, respect the poll time stored with the deployment.
        const stored = job.deployment.lastPolledAt ? Date.parse(job.deployment.lastPolledAt) : Number.NaN
        const last = Number.isFinite(stored) && stored <= at ? stored : Number.NEGATIVE_INFINITY
        state = { nextAttemptAt: last + POLL_INTERVAL_MS, failures: 0 }
        states.set(key, state)
      }
      if (at >= state.nextAttemptAt) due.push({ job, state })
    }
    for (const key of states.keys()) {
      if (!seen.has(key)) states.delete(key)
    }
    const results = await Promise.allSettled(due.map(({ job, state }) => poll(job, state, at)))
    for (const result of results) {
      if (result.status === 'rejected') log('Could not record a job result.', result.reason)
    }
  }

  function tick(): Promise<void> {
    if (pass === null && !shouldTick()) return Promise.resolve()
    pass ??= runPass()
      .catch((error) => log('Could not read running jobs.', error))
      .finally(() => {
        pass = null
      })
    return pass
  }

  return {
    start() {
      if (timer !== null) return
      timer = startTimer(() => {
        void tick()
      }, TICK_INTERVAL_MS)
      // Don't keep the process alive just for polling.
      ;(timer as { unref?: () => void } | null)?.unref?.()
    },
    stop() {
      if (timer === null) return
      stopTimer(timer)
      timer = null
    },
    tick,
    get running() {
      return timer !== null
    },
  }
}

// --- Process-wide monitor ----------------------------------------------------

const MONITOR_KEY = Symbol.for('opendeploy.jobMonitor')
type MonitorHolder = { [MONITOR_KEY]?: JobMonitor }
const holder = globalThis as MonitorHolder

/** Starts the process-wide Job_Monitor, or returns the one already running. */
export function startJobMonitor(deps: JobMonitorDeps = {}): JobMonitor {
  let monitor = holder[MONITOR_KEY]
  if (!monitor) {
    monitor = createJobMonitor(deps)
    holder[MONITOR_KEY] = monitor
  }
  monitor.start()
  return monitor
}

/** Stops and forgets the process-wide Job_Monitor. */
export function stopJobMonitor(): void {
  holder[MONITOR_KEY]?.stop()
  delete holder[MONITOR_KEY]
}
