/**
 * Executor for Migration_Runs (bulk-data-migration design, "Executor").
 *
 * This file holds the `JobWaiter` and the `MigrationExecutor`. The stages a
 * run goes through are in `run-stages.ts`.
 *
 * MigrationExecutor:
 * - Ticks every second while `shouldTick()` is true. The LeaseKeeper passes
 *   `() => lease.isOwner`, so only the Monitor_Lease holder runs migrations.
 * - Each tick lists the pending and running runs from storage and starts one
 *   driver (`driveRun`) per run that has none, for the kinds in
 *   `RUN_STAGE_PLANS`. A driver resumes from the stage and jobs stored on the
 *   run, so a new lease holder picks up where the last one stopped (R7.4,
 *   R8.5).
 * - `stop` cancels every wait. Drivers then end without writing, and the
 *   runs stay active in storage for the next holder.
 * - The same tick drives pending and running Data_Comparisons with
 *   `runComparison`, one driver per comparison. The org ids that scope the
 *   ID_Map come from the Salesforce CLI's org list, and the Lookup_Rules from
 *   the comparison's plan. A comparison whose Environment was removed or is
 *   no longer authorized fails. Comparison waits use their own JobWaiter that
 *   `stop` detaches instead of canceling, because `runComparison` stores a
 *   canceled wait as a canceled comparison; a stopped comparison stays
 *   active and resumes from its stored jobs (R15.16).
 *
 * JobWaiter (R7.4, R8.5, R15.16):
 * - Keeps one `waitExport` or `waitIngest` call in flight per Bulk API job.
 *   A second `wait` for the same org and job id shares the first one's loop.
 * - When the gateway returns `{ done: false }` (the CLI's own wait expired, see
 *   `isStillRunning` in `cli-data-gateway.ts`), it sleeps `pollDelayMs` and
 *   calls again. The CLI's resume already blocks for about 30 s, so the delay
 *   only keeps the sample gateway from spinning.
 * - A temporary gateway error (`isTemporaryGatewayError`: a thrown CLI
 *   timeout or a network error) is retried up to `MAX_TEMPORARY_RETRIES`
 *   times in a row, after 2 s, 4 s and 8 s; any answer from the gateway
 *   resets the count. Other thrown errors, such as an expired session, and a
 *   temporary error after the last retry are final: the job failed (R7.3,
 *   R8.4) and the outcome carries the CLI's message. The backoff sleep ends
 *   early on cancel, and `shouldContinue` is checked before and after it.
 * - `cancel` / an abort signal stop the loop. The Bulk API job itself keeps
 *   running in the org; the caller decides what to do with it.
 * - `shouldContinue` mirrors the Job_Monitor's `shouldTick`: when the
 *   Monitor_Lease is lost, loops end with `detached` and write nothing, so the
 *   next lease holder re-attaches from storage.
 * - Step helpers store each job on its Run_Step (`runSteps.update`) as soon as
 *   it starts, and its final state when the wait ends. `reattachSteps` starts a
 *   wait for every stored job still `running`, which is how a restart resumes.
 */

import { getConfig } from '../config'
import { getOrgRegistry } from '../environments/registry'
import { OrgGatewayError, type AuthorizedOrg } from '../salesforce/gateway'
import { getStorage, openScratchIndex as openSqliteScratchIndex, type Storage } from '../storage'
import { StorageNotFoundError } from '../storage/errors'
import type { ScratchIndex } from '../storage/scratch-index-types'
import type { DataMigrationStorage } from '../storage/types'
import { MAX_CHUNK_BYTES } from './chunk'
import { runComparison, type ComparisonContext } from './compare'
import type { DataGateway } from './gateway'
import { getDataGateway } from './index'
import { cryptoRandom, type RandomSource } from './masking'
import { driveRun, RUN_STAGE_PLANS, type StageDeps } from './run-stages'
import type { DataComparison, JobRef, MigrationRun, RunStep } from './types'
import { migrationWorkspace } from './workspace'

/** Wait between two wait calls after `{ done: false }`. */
export const JOB_POLL_DELAY_MS = 1000

/** The job fields a wait needs. */
export type WaitJob = Pick<JobRef, 'jobId' | 'op' | 'org'>

export type WaitOutcome =
  | { state: 'done' }
  | { state: 'failed'; message: string }
  /** Stopped by `cancel`, `cancelAll`, or the caller's abort signal. */
  | { state: 'canceled' }
  /** Stopped because `shouldContinue()` returned false; the job is left for the next lease holder. */
  | { state: 'detached' }

export type Sleep = (ms: number, signal: AbortSignal) => Promise<void>

export type JobWaiterDeps = {
  gateway: () => DataGateway | Promise<DataGateway>
  /** Only `runSteps` is used, by the step helpers. */
  storage: () => Pick<DataMigrationStorage, 'runSteps'>
  /** Resolves after `ms`, or early when `signal` aborts. Defaults to an unref'd timer. */
  sleep?: Sleep
  pollDelayMs?: number
  /** Checked before every wait call. Defaults to always true. */
  shouldContinue?: () => boolean
  /** Wait before retry number `attempt` (1-based) of a temporary failure. Defaults to 2 s, 4 s, 8 s. */
  retryDelayMs?: (attempt: number) => number
  /** Retries of temporary failures in a row before the job fails. Defaults to `MAX_TEMPORARY_RETRIES`. */
  maxRetries?: number
}

export type ReattachedJob = { stepId: string; job: JobRef; outcome: Promise<WaitOutcome> }

export type JobWaiter = {
  /** Waits until the job finishes. Shares the loop already running for the same org and job id. */
  wait(job: WaitJob, options?: { signal?: AbortSignal }): Promise<WaitOutcome>
  /** Stores `job` on the step with state `running`, replacing a stored job with the same id. */
  recordStepJob(stepId: string, job: Omit<JobRef, 'state'>): Promise<RunStep>
  /**
   * Waits for a job stored on a step and stores its final state (`done` or
   * `failed`). A canceled or detached wait leaves the stored state `running`.
   */
  waitStepJob(stepId: string, job: WaitJob, options?: { signal?: AbortSignal }): Promise<WaitOutcome>
  /** Starts `waitStepJob` for every job of the steps whose stored state is `running`. */
  reattachSteps(steps: readonly RunStep[], options?: { signal?: AbortSignal }): ReattachedJob[]
  /** Stops the loop of one job (every org). */
  cancel(jobId: string): void
  cancelAll(): void
  /** Job ids with a loop running. */
  inFlight(): string[]
}

/** Retries of a temporary wait failure in a row before the job fails (R7.3, R8.4). */
export const MAX_TEMPORARY_RETRIES = 3
/** First retry delay; each later retry doubles it. */
export const RETRY_BASE_DELAY_MS = 2000

/** 2 s, 4 s, 8 s, ... (the Job_Monitor's doubling backoff, with a shorter base). */
export function defaultRetryDelayMs(attempt: number): number {
  return RETRY_BASE_DELAY_MS * 2 ** Math.max(0, attempt - 1)
}

/**
 * Node and HTTP client error codes and names that `sf` reports when the
 * connection to the org failed. The CLI puts them in the JSON `name`, or
 * leaves `name` generic and starts the message with the code.
 */
const NETWORK_ERROR_NAMES: ReadonlySet<string> = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ENETUNREACH',
  'ENETDOWN',
  'EHOSTUNREACH',
  'EPIPE',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'FetchError',
  'RequestError',
  'SocketError',
])
const NETWORK_CODE_IN_MESSAGE = /\b(?:ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENETUNREACH|ENETDOWN|EHOSTUNREACH|EPIPE)\b|\bsocket hang up\b/

/** Expired or revoked sessions: the user has to log in again, so a retry cannot help. */
const AUTH_ERROR_NAMES: ReadonlySet<string> = new Set([
  'INVALID_SESSION_ID',
  'INVALID_AUTH_HEADER',
  'RefreshTokenAuthError',
  'invalid_grant',
  'NamedOrgNotFoundError',
  'NoOrgFound',
])

/**
 * True for a wait failure that a later call may not hit: a CLI_Runner
 * timeout, or a network error. Expired sessions, a missing CLI, bad output,
 * and every other command failure are final.
 *
 * `CliDataGateway.waitExport` and `waitIngest` already turn a timeout of the
 * wait command into `{ done: false }` (`isStillRunning`), which the waiter
 * treats as a poll, not a failure. A timeout only reaches this check when a
 * gateway throws it, so the two never count the same timeout twice.
 */
export function isTemporaryGatewayError(error: unknown): boolean {
  if (error instanceof OrgGatewayError) {
    const { kind, name, message } = error.error
    if (kind === 'timeout') return true
    if (kind !== 'command_failed') return false
    if (AUTH_ERROR_NAMES.has(name)) return false
    return NETWORK_ERROR_NAMES.has(name) || NETWORK_CODE_IN_MESSAGE.test(message)
  }
  // A Node network error thrown outside the CLI (for example by a gateway factory).
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' && NETWORK_ERROR_NAMES.has(code)
}

function errorMessage(error: unknown): string {
  if (error instanceof OrgGatewayError) return error.error.message
  if (error instanceof Error && error.message) return error.message
  return String(error)
}

const defaultSleep: Sleep = (ms, signal) =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const timer = setTimeout(done, ms)
    ;(timer as { unref?: () => void }).unref?.()
    signal.addEventListener('abort', done, { once: true })
    function done() {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
  })

type Loop = { jobId: string; controller: AbortController; outcome: Promise<WaitOutcome> }

const keyOf = (job: WaitJob): string => `${job.org}\u0000${job.jobId}`

export function createJobWaiter(deps: JobWaiterDeps): JobWaiter {
  const sleep = deps.sleep ?? defaultSleep
  const pollDelayMs = deps.pollDelayMs ?? JOB_POLL_DELAY_MS
  const shouldContinue = deps.shouldContinue ?? (() => true)
  const retryDelayMs = deps.retryDelayMs ?? defaultRetryDelayMs
  const maxRetries = deps.maxRetries ?? MAX_TEMPORARY_RETRIES

  const loops = new Map<string, Loop>()
  /** Serializes read-modify-write of one step's `jobs`. */
  const stepLocks = new Map<string, Promise<unknown>>()

  async function run(job: WaitJob, signal: AbortSignal): Promise<WaitOutcome> {
    /** Temporary failures in a row; any answer from the gateway resets it. */
    let failures = 0
    for (;;) {
      if (signal.aborted) return { state: 'canceled' }
      if (!shouldContinue()) return { state: 'detached' }
      let done: boolean
      try {
        const gateway = await deps.gateway()
        const outcome =
          job.op === 'export'
            ? await gateway.waitExport({ org: job.org, jobId: job.jobId })
            : await gateway.waitIngest({ org: job.org, jobId: job.jobId, op: job.op })
        done = outcome.done
        failures = 0
      } catch (error) {
        if (signal.aborted) return { state: 'canceled' }
        if (!isTemporaryGatewayError(error) || failures >= maxRetries) {
          return { state: 'failed', message: errorMessage(error) }
        }
        failures += 1
        if (!shouldContinue()) return { state: 'detached' }
        await sleep(retryDelayMs(failures), signal)
        continue
      }
      if (signal.aborted) return { state: 'canceled' }
      if (done) return { state: 'done' }
      await sleep(pollDelayMs, signal)
    }
  }

  function loopFor(job: WaitJob): Loop {
    const key = keyOf(job)
    const existing = loops.get(key)
    if (existing) return existing
    const controller = new AbortController()
    const canceled = new Promise<WaitOutcome>((resolve) =>
      controller.signal.addEventListener('abort', () => resolve({ state: 'canceled' }), { once: true }),
    )
    // A cancel resolves at once; a gateway call already running finishes in the background and is ignored.
    const outcome = Promise.race([run(job, controller.signal), canceled]).finally(() => {
      if (loops.get(key) === loop) loops.delete(key)
    })
    const loop: Loop = { jobId: job.jobId, controller, outcome }
    loops.set(key, loop)
    return loop
  }

  function wait(job: WaitJob, options: { signal?: AbortSignal } = {}): Promise<WaitOutcome> {
    const loop = loopFor(job)
    const signal = options.signal
    if (signal) {
      if (signal.aborted) loop.controller.abort()
      else signal.addEventListener('abort', () => loop.controller.abort(), { once: true })
    }
    return loop.outcome
  }

  function withStep<T>(stepId: string, task: () => Promise<T>): Promise<T> {
    const previous = stepLocks.get(stepId) ?? Promise.resolve()
    const next = previous.then(task, task)
    const settled = next.catch(() => undefined)
    stepLocks.set(stepId, settled)
    void settled.then(() => {
      if (stepLocks.get(stepId) === settled) stepLocks.delete(stepId)
    })
    return next
  }

  function putJob(stepId: string, job: JobRef): Promise<RunStep> {
    return withStep(stepId, async () => {
      const runSteps = deps.storage().runSteps
      const step = await runSteps.get(stepId)
      if (!step) throw new StorageNotFoundError('run_step', stepId)
      const same = (j: JobRef) => j.jobId === job.jobId && j.org === job.org
      const jobs = step.jobs.some(same)
        ? step.jobs.map((j) => (same(j) ? { ...j, ...job } : j))
        : [...step.jobs, job]
      return runSteps.update(stepId, { jobs })
    })
  }

  async function waitStepJob(stepId: string, job: WaitJob, options: { signal?: AbortSignal } = {}): Promise<WaitOutcome> {
    const outcome = await wait(job, options)
    if (outcome.state === 'done' || outcome.state === 'failed') {
      await withStep(stepId, async () => {
        const runSteps = deps.storage().runSteps
        const step = await runSteps.get(stepId)
        if (!step) return
        const state: JobRef['state'] = outcome.state === 'done' ? 'done' : 'failed'
        const jobs = step.jobs.map((j) => (j.jobId === job.jobId && j.org === job.org ? { ...j, state } : j))
        await runSteps.update(stepId, { jobs })
      })
    }
    return outcome
  }

  return {
    wait,
    recordStepJob: (stepId, job) => putJob(stepId, { ...job, state: 'running' }),
    waitStepJob,
    reattachSteps(steps, options = {}) {
      const out: ReattachedJob[] = []
      for (const step of steps) {
        for (const job of step.jobs) {
          if (job.state !== 'running') continue
          out.push({ stepId: step.id, job, outcome: waitStepJob(step.id, job, options) })
        }
      }
      return out
    },
    cancel(jobId) {
      for (const loop of loops.values()) if (loop.jobId === jobId) loop.controller.abort()
    },
    cancelAll() {
      for (const loop of loops.values()) loop.controller.abort()
    },
    inFlight: () => [...new Set([...loops.values()].map((l) => l.jobId))],
  }
}

// ---------------------------------------------------------------------------
// MigrationExecutor

/** How often the executor looks for runs to drive. */
export const MIGRATION_TICK_MS = 1000
/** Exports of one run in flight at a time (design: "Executor"). */
export const MAX_CONCURRENT_EXPORTS = 3

type TimerHandle = unknown

export type MigrationExecutorDeps = {
  storage?: () => Storage
  gateway?: () => Promise<DataGateway>
  /** Data_Directory holding the `migrations` folder. Defaults to `config.dataDir`. */
  dataDir?: () => string
  /** Opens a fresh ScratchIndex file. Defaults to the SQLite implementation. */
  openScratchIndex?: (file: string) => ScratchIndex | Promise<ScratchIndex>
  /** Masking randomness. Defaults to `crypto.randomInt`. */
  random?: RandomSource
  /**
   * A tick does nothing while this returns false, and waits end detached.
   * The LeaseKeeper passes `() => lease.isOwner`. Defaults to always true.
   */
  shouldTick?: () => boolean
  setInterval?: (callback: () => void, ms: number) => TimerHandle
  clearInterval?: (handle: TimerHandle) => void
  /** Called with a message and the error when a driver or tick fails. Never gets record values. */
  log?: (message: string, error: unknown) => void
  sleep?: Sleep
  pollDelayMs?: number
  maxConcurrentExports?: number
  maxChunkBytes?: number
  /** Clock for Rollback retention (R12.7) and rolled-back marks. Defaults to `new Date()`. */
  now?: () => Date
  /** The orgs `sf org list` reports, for comparison org ids. Defaults to the Org_Registry's cached list. */
  orgs?: () => Promise<AuthorizedOrg[]>
  /** Opens a fresh comparison ScratchIndex file. Defaults to the SQLite implementation. */
  openComparisonIndex?: (file: string) => ScratchIndex
}

export type MigrationExecutor = {
  /** Starts the one-second timer. Calling it again does nothing. */
  start(): void
  /** Stops the timer and every wait. Runs stay active in storage. */
  stop(): void
  /** Runs one pass. Overlapping calls share the pass already running. */
  tick(): Promise<void>
  /** Resolves when every driver started so far has ended. */
  idle(): Promise<void>
  /** Ids of runs with a driver. */
  activeRuns(): string[]
  /** Ids of Data_Comparisons with a driver. */
  activeComparisons(): string[]
  readonly running: boolean
}

export function createMigrationExecutor(deps: MigrationExecutorDeps = {}): MigrationExecutor {
  const storage = deps.storage ?? getStorage
  const gateway = deps.gateway ?? getDataGateway
  const dataDir = deps.dataDir ?? (() => getConfig().dataDir)
  const startTimer = deps.setInterval ?? ((callback, ms) => setInterval(callback, ms))
  const stopTimer = deps.clearInterval ?? ((handle) => clearInterval(handle as ReturnType<typeof setInterval>))
  const log = deps.log ?? ((message, error) => console.warn(`[migration-executor] ${message}`, errorMessage(error)))
  const shouldTick = deps.shouldTick ?? (() => true)

  const waiter = createJobWaiter({
    gateway,
    storage,
    shouldContinue: shouldTick,
    ...(deps.sleep ? { sleep: deps.sleep } : {}),
    ...(deps.pollDelayMs !== undefined ? { pollDelayMs: deps.pollDelayMs } : {}),
  })
  const drivers = new Map<string, Promise<void>>()
  const comparisonDrivers = new Map<string, Promise<void>>()
  let timer: TimerHandle | null = null
  let pass: Promise<void> | null = null
  /** Set by `stop`: comparison waits end detached, so their comparisons stay active. */
  let stopped = false
  const comparisonWaiter = createJobWaiter({
    gateway,
    storage,
    shouldContinue: () => !stopped && shouldTick(),
    ...(deps.sleep ? { sleep: deps.sleep } : {}),
    ...(deps.pollDelayMs !== undefined ? { pollDelayMs: deps.pollDelayMs } : {}),
  })
  const orgs = deps.orgs ?? (async () => (await getOrgRegistry().listOrgs()).orgs)

  async function orgOf(envId: string): Promise<string | null> {
    const env = await storage().environments.get(envId)
    return env && env.removedAt === null ? env.username : null
  }

  async function drive(run: MigrationRun, gw: DataGateway): Promise<void> {
    const runs = storage().migrationRuns
    let current = run
    if (current.status === 'pending') current = await runs.update(run.id, { status: 'running' })
    const stageDeps: StageDeps = {
      storage: storage(),
      gateway: gw,
      waiter,
      openScratchIndex: deps.openScratchIndex ?? openSqliteScratchIndex,
      random: deps.random ?? cryptoRandom,
      shouldContinue: shouldTick,
      maxConcurrentExports: deps.maxConcurrentExports ?? MAX_CONCURRENT_EXPORTS,
      maxChunkBytes: deps.maxChunkBytes ?? MAX_CHUNK_BYTES,
      ...(deps.now ? { now: deps.now } : {}),
    }
    const orgs = { source: await orgOf(current.sourceEnvId), target: await orgOf(current.targetEnvId) }
    await driveRun(stageDeps, current, migrationWorkspace(current.id, dataDir()), orgs)
  }

  /** The orgs of a comparison, or the reason it cannot run. A failing org list is thrown, so the next tick tries again. */
  async function comparisonContext(comparison: DataComparison): Promise<{ ok: true; context: ComparisonContext } | { ok: false; message: string }> {
    let authorized: AuthorizedOrg[] | null = null
    const side = async (envId: string, role: 'source' | 'target') => {
      const env = await storage().environments.get(envId)
      if (!env || env.removedAt !== null) return { ok: false as const, message: `The ${role} environment was removed.` }
      authorized ??= await orgs()
      const orgId = authorized.find((o) => o.username === env.username)?.orgId ?? null
      if (!orgId) {
        return { ok: false as const, message: `The ${role} environment "${env.label}" is not authorized in the Salesforce CLI.` }
      }
      return { ok: true as const, org: { org: env.username, orgId } }
    }
    const source = await side(comparison.sourceEnvId, 'source')
    if (!source.ok) return source
    const target = await side(comparison.targetEnvId, 'target')
    if (!target.ok) return target
    const plan = comparison.planId === null ? null : await storage().migrationPlans.get(comparison.planId)
    const lookupRules = plan ? Object.fromEntries(plan.objects.map((o) => [o.object, o.lookupRules])) : undefined
    return { ok: true, context: { source: source.org, target: target.org, ...(lookupRules ? { lookupRules } : {}) } }
  }

  async function driveComparison(comparison: DataComparison, gw: DataGateway): Promise<void> {
    const resolved = await comparisonContext(comparison)
    if (!resolved.ok) {
      await storage().dataComparisons.update(comparison.id, { status: 'failed', errorMessage: resolved.message })
      return
    }
    await runComparison(comparison.id, resolved.context, {
      gateway: gw,
      storage: storage(),
      waiter: comparisonWaiter,
      openIndex: deps.openComparisonIndex ?? openSqliteScratchIndex,
      dataDir: dataDir(),
    })
  }

  async function comparisonPass(gw: () => Promise<DataGateway>): Promise<void> {
    const active = await storage().dataComparisons.listActive()
    const todo = active.filter((c) => !comparisonDrivers.has(c.id))
    if (todo.length === 0) return
    const g = await gw()
    for (const comparison of todo) {
      if (comparison.mode !== g.mode) continue
      const driver = driveComparison(comparison, g)
        .catch((error) => log(`The data comparison ${comparison.id} could not advance.`, error))
        .finally(() => {
          if (comparisonDrivers.get(comparison.id) === driver) comparisonDrivers.delete(comparison.id)
        })
      comparisonDrivers.set(comparison.id, driver)
    }
  }

  async function runPass(): Promise<void> {
    let gw: Promise<DataGateway> | null = null
    const sharedGateway = () => (gw ??= gateway())
    await Promise.all([
      migrationPass(sharedGateway),
      comparisonPass(sharedGateway).catch((error) => log('Could not read active Data_Comparisons.', error)),
    ])
  }

  async function migrationPass(gw: () => Promise<DataGateway>): Promise<void> {
    const active = await storage().migrationRuns.listActive()
    const todo = active.filter((run) => !drivers.has(run.id) && RUN_STAGE_PLANS[run.kind] !== undefined)
    if (todo.length === 0) return
    const g = await gw()
    for (const run of todo) {
      if (run.mode !== g.mode) continue
      const driver = drive(run, g)
        .catch((error) => log(`The run ${run.id} could not advance.`, error))
        .finally(() => {
          if (drivers.get(run.id) === driver) drivers.delete(run.id)
        })
      drivers.set(run.id, driver)
    }
  }

  function tick(): Promise<void> {
    if (pass === null && !shouldTick()) return Promise.resolve()
    pass ??= runPass()
      .catch((error) => log('Could not read active Migration_Runs.', error))
      .finally(() => {
        pass = null
      })
    return pass
  }

  return {
    start() {
      if (timer !== null) return
      stopped = false
      timer = startTimer(() => {
        void tick()
      }, MIGRATION_TICK_MS)
      ;(timer as { unref?: () => void } | null)?.unref?.()
    },
    stop() {
      if (timer !== null) {
        stopTimer(timer)
        timer = null
      }
      waiter.cancelAll()
      // Comparison waits end detached at their next check, leaving the comparisons active.
      stopped = true
    },
    tick,
    async idle() {
      while (drivers.size > 0 || comparisonDrivers.size > 0) {
        await Promise.all([...drivers.values(), ...comparisonDrivers.values()])
      }
    },
    activeRuns: () => [...drivers.keys()],
    activeComparisons: () => [...comparisonDrivers.keys()],
    get running() {
      return timer !== null
    },
  }
}

// --- Process-wide executor ---------------------------------------------------

const EXECUTOR_KEY = Symbol.for('opendeploy.migrationExecutor')
type ExecutorHolder = { [EXECUTOR_KEY]?: MigrationExecutor }
const executorHolder = globalThis as ExecutorHolder

/** Starts the process-wide MigrationExecutor, or returns the one already running. */
export function startMigrationExecutor(deps: MigrationExecutorDeps = {}): MigrationExecutor {
  let executor = executorHolder[EXECUTOR_KEY]
  if (!executor) {
    executor = createMigrationExecutor(deps)
    executorHolder[EXECUTOR_KEY] = executor
  }
  executor.start()
  return executor
}

/** Stops and forgets the process-wide MigrationExecutor. */
export function stopMigrationExecutor(): void {
  executorHolder[EXECUTOR_KEY]?.stop()
  delete executorHolder[EXECUTOR_KEY]
}
