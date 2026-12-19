/**
 * OrgOperationMonitor: polls the long-running Org_Operations and finishes them
 * (design "OrgOperationMonitor").
 *
 * - A timer ticks every second while `shouldTick()` is true. The LeaseKeeper
 *   starts the monitor next to the Job_Monitor and passes the same
 *   `() => keeper.isOwner`, so only the Monitor_Lease holder polls (R12.6).
 * - Each tick reads the running operations of the current mode from storage,
 *   so a new lease holder after a restart keeps tracking them from the stored
 *   job id, test run id, or Sandbox_Name (R12.5).
 * - `isDue` spaces the reads of one operation by `POLL_MS[kind]` from the
 *   stored `lastPolledAt`, and waits out any stored backoff (`nextAttemptAt`).
 *   Because both live in storage, the spacing holds across processes and
 *   restarts (R6.11, R9.5, R10.7, R11.3).
 * - Scratch creation: `New` and `Creating` keep polling. `Active` runs
 *   `resumeScratch` (R6.12), inserts the Managed_Scratch_Org (R6.13), reads
 *   `sf org list` again, saves the Environment if asked (R6.14), invalidates
 *   the quota (R4.5), and starts the follow-up push (R6.15). `Error` fails the
 *   operation with the ErrorCode (R6.16).
 * - Test_Run: `Completed` and `Failed` read the result and store it (R9.6 to
 *   R9.8). `Aborted` cancels the operation.
 * - Sandbox creation and refresh: `Completed` runs `resumeSandbox` (R10.8,
 *   R11.4) and, for a creation, saves the Environment if asked (R10.9).
 *   Statuses that start with `Error`, and `Discarded`, fail the operation
 *   (R10.10). Other statuses store the copy progress.
 * - A failed read is retried with the Job_Monitor's backoff. After
 *   `MAX_POLL_FAILURES` consecutive failures the operation fails with the
 *   last error.
 * - The startup sweep runs once per process, on the first tick that holds the
 *   lease. It fails `push`, `pull`, `scratch_delete`, and `sandbox_delete`
 *   rows that are still active and whose owner process is not live (R12.8).
 */

import { getConfig } from '../config'
import { defaultBackoffMs, MAX_REPORT_FAILURES, TICK_INTERVAL_MS } from '../deployments/job-monitor'
import { getOrgRegistry, type OrgRegistry } from '../environments/registry'
import { isSyncOwnerAlive, processSyncOwnerId } from '../org-history/scheduler'
import { redactText } from '../salesforce/redact'
import {
  getStorage,
  StorageConstraintError,
  type OrgOperation,
  type OrgOperationKind,
  type OrgOperationPatch,
  type OrgSourceMode,
  type Storage,
} from '../storage'
import type { OrgLifecycleGateway, ScratchOrgReady, TestRunResult } from './gateway'
import { getOrgLifecycleGateway } from './index'
import { sandboxStatusKind } from './sandboxes'
import {
  getOrgLifecycleService,
  toCliError,
  type Actor,
  type OrgLifecycleService,
  type SandboxActionParams,
  type SandboxCreateParams,
  type ScratchCreateParams,
  type TestRunParams,
} from './service'

// ---------------------------------------------------------------------------
// Scheduling

/** The kinds the monitor polls; the rest run in the background of the process that started them. */
export type PolledKind = 'scratch_create' | 'test_run' | 'sandbox_create' | 'sandbox_refresh'

export const POLLED_KINDS: readonly PolledKind[] = ['scratch_create', 'test_run', 'sandbox_create', 'sandbox_refresh']

/** Kinds without a resumable id; the startup sweep fails them when their owner is gone (R12.8). */
export const NON_RESUMABLE_KINDS: readonly OrgOperationKind[] = ['push', 'pull', 'scratch_delete', 'sandbox_delete']

/** Minimum time between two status reads of one operation (R6.11, R9.5, R10.7, R11.3). */
export const POLL_MS: Record<PolledKind, number> = {
  scratch_create: 10_000,
  test_run: 5_000,
  sandbox_create: 60_000,
  sandbox_refresh: 60_000,
}

/** Consecutive failed reads after which the operation fails with the last error. */
export const MAX_POLL_FAILURES = MAX_REPORT_FAILURES

/** The message of a non-resumable operation the startup sweep fails (R12.8). */
export const INTERRUPTED_MESSAGE = 'Interrupted by a restart. Run it again.'

export function isPolledKind(kind: OrgOperationKind): kind is PolledKind {
  return (POLLED_KINDS as readonly string[]).includes(kind)
}

/**
 * True when at least `POLL_MS[kind]` has passed since the last read and any
 * backoff time has passed. An operation never read, with no backoff, is due.
 */
export function isDue(
  op: { kind: PolledKind; lastPolledAt: number | null; nextAttemptAt: number | null },
  now: number,
): boolean {
  if (op.lastPolledAt !== null && now - op.lastPolledAt < POLL_MS[op.kind]) return false
  if (op.nextAttemptAt !== null && now < op.nextAttemptAt) return false
  return true
}

// ---------------------------------------------------------------------------
// Monitor

type TimerHandle = unknown

export type OrgOperationMonitorDeps = {
  storage?: () => Storage
  gateway?: () => Promise<OrgLifecycleGateway>
  /**
   * The follow-up push (R6.15), quota and scratch org list invalidation (R4.5),
   * and Sandbox_List invalidation (org-metadata-cache R9.4). Defaults to
   * `getOrgLifecycleService()`.
   */
  service?: () => Pick<OrgLifecycleService, 'push' | 'invalidateQuota' | 'invalidateSandboxList'>
  /** Refreshes `sf org list` and saves Environments (R6.14, R10.9). Defaults to `getOrgRegistry()`. */
  registry?: () => Pick<OrgRegistry, 'listOrgs' | 'save'>
  /** Which mode's operations to poll. Defaults to `config.orgSource`. */
  mode?: () => OrgSourceMode
  /** Milliseconds since the epoch. Defaults to `Date.now`. */
  now?: () => number
  setInterval?: (callback: () => void, ms: number) => TimerHandle
  clearInterval?: (handle: TimerHandle) => void
  /** Wait after `failures` consecutive failed reads. Defaults to the Job_Monitor's backoff. */
  backoffMs?: (failures: number) => number
  /** True when the process that owns a non-resumable operation is still running. */
  isOwnerAlive?: (ownerId: string | null) => boolean
  /** Run the startup sweep on the first tick that may run. Defaults to true. */
  sweepOnStart?: boolean
  /** Called once the startup sweep has run. */
  onSwept?: () => void
  log?: (message: string, error: unknown) => void
  /** A tick does nothing while this returns false (R12.6). Defaults to always true. */
  shouldTick?: () => boolean
}

export type OrgOperationMonitor = {
  /** Starts the one-second timer. Calling it again does nothing. */
  start(): void
  /** Stops the timer. A tick already running finishes. */
  stop(): void
  /** Runs one pass. Overlapping calls share the pass already running. */
  tick(): Promise<void>
  /** Fails interrupted non-resumable operations whose owner is gone (R12.8). Returns their ids. */
  sweepInterrupted(): Promise<string[]>
  readonly running: boolean
}

/** What one status read decided. */
type Step =
  | { kind: 'progress'; progress: unknown }
  | { kind: 'final'; patch: OrgOperationPatch; after?: () => Promise<void> }

function errorMessage(error: unknown): string {
  return toCliError(error).message
}

function actorOf(params: { agentSessionId?: string | null }): Actor {
  return params.agentSessionId ? { kind: 'agent', sessionId: params.agentSessionId } : { kind: 'user' }
}

function testFailureMessage(status: 'Completed' | 'Failed', result: TestRunResult): string | null {
  const total = result.passed + result.failed + result.skipped
  if (status === 'Completed' && result.failed === 0) return null
  if (result.failed > 0) return `${result.failed} of ${total} test${total === 1 ? '' : 's'} failed.`
  return 'The test run failed.'
}

export function createOrgOperationMonitor(deps: OrgOperationMonitorDeps = {}): OrgOperationMonitor {
  const storage = deps.storage ?? getStorage
  const gateway = deps.gateway ?? getOrgLifecycleGateway
  const service = deps.service ?? getOrgLifecycleService
  const registry = deps.registry ?? getOrgRegistry
  const mode = deps.mode ?? (() => getConfig().orgSource)
  const now = deps.now ?? Date.now
  const startTimer = deps.setInterval ?? ((callback, ms) => setInterval(callback, ms))
  const stopTimer = deps.clearInterval ?? ((handle) => clearInterval(handle as ReturnType<typeof setInterval>))
  const backoffMs = deps.backoffMs ?? defaultBackoffMs
  const isOwnerAlive = deps.isOwnerAlive ?? ((ownerId: string | null) => isSyncOwnerAlive(ownerId, processSyncOwnerId()))
  const log = deps.log ?? ((message, error) => console.warn(`[org-operation-monitor] ${message}`, error))
  const shouldTick = deps.shouldTick ?? (() => true)

  let sweepPending = deps.sweepOnStart ?? true
  let timer: TimerHandle | null = null
  let pass: Promise<void> | null = null

  /** The stored row when it is still the running operation that was read. */
  async function stillRunning(op: OrgOperation): Promise<OrgOperation | null> {
    const latest = await storage().orgOperations.get(op.id)
    return latest && latest.status === 'running' && latest.jobRef === op.jobRef ? latest : null
  }

  function invalidateQuota(devHub: string | null): void {
    try {
      service().invalidateQuota(devHub ?? undefined)
    } catch (error) {
      log('Could not discard the cached scratch org quota.', error)
    }
  }

  function invalidateSandboxList(productionOrg: string | null): void {
    if (!productionOrg) return
    try {
      service().invalidateSandboxList(productionOrg)
    } catch (error) {
      log('Could not mark the stored sandbox list stale.', error)
    }
  }

  async function refreshOrgList(): Promise<void> {
    await registry()
      .listOrgs({ refresh: true })
      .catch((error) => log('Could not read sf org list again.', error))
  }

  /** Saves the org as an Environment; a failure is reported in the result, not as an operation failure. */
  async function saveEnvironment(
    username: string,
    label: string | null,
  ): Promise<{ environmentId: string | null; environmentError: string | null }> {
    if (!label) return { environmentId: null, environmentError: null }
    try {
      const saved = await registry().save({ username, label })
      if (saved.ok) return { environmentId: saved.value.id, environmentError: null }
      return { environmentId: null, environmentError: redactText(saved.error.message) }
    } catch (error) {
      return { environmentId: null, environmentError: errorMessage(error) }
    }
  }

  // -- Scratch creation ---------------------------------------------------

  async function scratchStep(op: OrgOperation): Promise<Step> {
    const params = op.params as Partial<ScratchCreateParams>
    const devHub = params.devHub ?? op.parentOrg ?? ''
    const jobId = op.jobRef as string
    const info = await (await gateway()).readScratchInfo(devHub, jobId)
    switch (info.status) {
      case 'New':
      case 'Creating':
        return { kind: 'progress', progress: { status: info.status } }
      case 'Error':
        return {
          kind: 'final',
          patch: {
            status: 'failed',
            progress: { status: info.status },
            errorMessage: redactText(
              info.errorCode
                ? `The scratch org creation failed with the error code ${info.errorCode}.`
                : 'The scratch org creation failed.',
            ),
          },
          after: async () => invalidateQuota(devHub),
        }
      case 'Deleted':
        return {
          kind: 'final',
          patch: {
            status: 'failed',
            progress: { status: info.status },
            errorMessage: 'The scratch org was deleted before it was ready.',
          },
          after: async () => invalidateQuota(devHub),
        }
      case 'Active': {
        // R6.12: `sf org resume scratch` authorizes the new org. A failure here is a failed read.
        const ready = await (await gateway()).resumeScratch(jobId)
        return finishScratch(op, params, devHub, ready)
      }
    }
  }

  async function finishScratch(
    op: OrgOperation,
    params: Partial<ScratchCreateParams>,
    devHub: string,
    ready: ScratchOrgReady,
  ): Promise<Step> {
    // R6.13: the Managed_Scratch_Org. A row left by an earlier, interrupted finish is kept.
    try {
      await storage().managedScratchOrgs.create({
        mode: op.mode,
        username: ready.username,
        orgId: ready.orgId,
        alias: params.alias ?? null,
        devHubUsername: devHub,
        expirationDate: ready.expirationDate,
        operationId: op.id,
      })
    } catch (error) {
      if (!(error instanceof StorageConstraintError && error.constraint === 'managed_scratch_org_exists')) {
        log(`Could not record the managed scratch org ${ready.username}.`, error)
      }
    }
    await refreshOrgList()
    // R6.14
    const environment = await saveEnvironment(ready.username, params.saveAsLabel ?? null)
    const result = {
      username: ready.username,
      orgId: ready.orgId,
      alias: params.alias ?? null,
      expirationDate: ready.expirationDate,
      ...environment,
      pushOperationId: null as string | null,
      pushError: null as string | null,
    }
    return {
      kind: 'final',
      patch: { status: 'succeeded', progress: { status: 'Active' }, result },
      after: async () => {
        // R4.5: the creation reached a Final_Status.
        invalidateQuota(devHub)
        // R6.15: the follow-up push, started once the creation no longer holds the target.
        const projectId = params.pushProjectId ?? null
        if (!projectId) return
        let push: { pushOperationId: string | null; pushError: string | null }
        try {
          const started = await service().push({ projectId, org: ready.username }, actorOf(params))
          push = started.ok
            ? { pushOperationId: started.value.id, pushError: null }
            : { pushOperationId: null, pushError: started.error.message }
        } catch (error) {
          push = { pushOperationId: null, pushError: errorMessage(error) }
        }
        await storage().orgOperations.update(op.id, { result: { ...result, ...push } })
      },
    }
  }

  // -- Test_Runs ----------------------------------------------------------

  async function testStep(op: OrgOperation): Promise<Step> {
    const params = op.params as Partial<TestRunParams>
    const org = params.org ?? ''
    const testRunId = op.jobRef as string
    const progress = await (await gateway()).readTestProgress(org, testRunId)
    if (progress.status === 'Queued' || progress.status === 'Processing') {
      return { kind: 'progress', progress }
    }
    if (progress.status === 'Aborted') {
      return { kind: 'final', patch: { status: 'canceled', progress, errorMessage: 'The test run was aborted.' } }
    }
    // R9.6: `sf apex get test` once the run is done. A failure here is a failed read.
    const result = await (await gateway()).readTestResult(org, testRunId)
    const failure = testFailureMessage(progress.status, result)
    return {
      kind: 'final',
      patch: {
        status: failure === null ? 'succeeded' : 'failed',
        progress,
        // R9.7, R9.8: counts, coverage, and each failure.
        result,
        errorMessage: failure,
      },
    }
  }

  // -- Sandbox creation and refresh ---------------------------------------

  async function sandboxStep(op: OrgOperation): Promise<Step> {
    const params = op.params as Partial<SandboxCreateParams & SandboxActionParams>
    const productionOrg = params.productionOrg ?? op.parentOrg ?? ''
    const name = params.name ?? (op.jobRef as string)
    const record = await (await gateway()).readSandboxProcess(productionOrg, name)
    if (!record) throw new Error(`No copy of the sandbox ${name} was found in ${productionOrg}.`)
    const progress = { status: record.status, copyProgress: record.copyProgress }
    const status = sandboxStatusKind(record.status)
    if (status === 'in_progress') return { kind: 'progress', progress }
    if (status === 'failed') {
      // R10.10
      return {
        kind: 'final',
        patch: {
          status: 'failed',
          progress,
          errorMessage: redactText(`The sandbox copy of ${name} ended with the status ${record.status}.`),
        },
        after: async () => invalidateSandboxList(productionOrg),
      }
    }
    // R10.8, R11.4: authorize the sandbox. A failure here is a failed read.
    const { username } = await (await gateway()).resumeSandbox({ productionOrg, name })
    await refreshOrgList()
    // R10.9: only a creation saves an Environment.
    const environment =
      op.kind === 'sandbox_create'
        ? await saveEnvironment(username, params.saveAsLabel ?? null)
        : { environmentId: null, environmentError: null }
    return {
      kind: 'final',
      patch: { status: 'succeeded', progress: { ...progress, copyProgress: 100 }, result: { username, ...environment } },
      // R9.4: the creation or refresh finished.
      after: async () => invalidateSandboxList(productionOrg),
    }
  }

  function stepFor(op: OrgOperation & { kind: PolledKind }): Promise<Step> {
    switch (op.kind) {
      case 'scratch_create':
        return scratchStep(op)
      case 'test_run':
        return testStep(op)
      case 'sandbox_create':
      case 'sandbox_refresh':
        return sandboxStep(op)
    }
  }

  // -- One operation ------------------------------------------------------

  async function poll(op: OrgOperation & { kind: PolledKind }, at: number): Promise<void> {
    let step: Step
    try {
      step = await stepFor(op)
    } catch (error) {
      const latest = await stillRunning(op)
      if (!latest) return
      const failures = latest.pollFailures + 1
      if (failures >= MAX_POLL_FAILURES) {
        await storage().orgOperations.update(op.id, {
          status: 'failed',
          errorMessage: errorMessage(error),
          pollFailures: failures,
          lastPolledAt: at,
          nextAttemptAt: null,
        })
        if (op.kind === 'scratch_create') {
          invalidateQuota((op.params as Partial<ScratchCreateParams>).devHub ?? op.parentOrg)
        }
        if (op.kind === 'sandbox_create' || op.kind === 'sandbox_refresh') {
          invalidateSandboxList((op.params as { productionOrg?: string }).productionOrg ?? op.parentOrg)
        }
        return
      }
      await storage().orgOperations.update(op.id, {
        pollFailures: failures,
        lastPolledAt: at,
        nextAttemptAt: at + backoffMs(failures),
      })
      return
    }

    // Another process may have finished or canceled the operation meanwhile.
    if (!(await stillRunning(op))) return
    const polled: OrgOperationPatch = { lastPolledAt: at, pollFailures: 0, nextAttemptAt: null }
    if (step.kind === 'progress') {
      await storage().orgOperations.update(op.id, { ...polled, progress: step.progress })
      return
    }
    // R12.7: storage sets finishedAt with the final status.
    await storage().orgOperations.update(op.id, { ...polled, ...step.patch })
    await step.after?.()
  }

  // -- Startup sweep ------------------------------------------------------

  async function sweepInterrupted(): Promise<string[]> {
    const active = await storage().orgOperations.listActive()
    const swept: string[] = []
    for (const op of active) {
      if (!NON_RESUMABLE_KINDS.includes(op.kind)) continue
      // A live MCP or Web_App process still runs its own push, pull, or deletion.
      if (isOwnerAlive(op.ownerId)) continue
      const latest = await storage().orgOperations.get(op.id)
      if (!latest || (latest.status !== 'pending' && latest.status !== 'running')) continue
      await storage().orgOperations.update(op.id, { status: 'failed', errorMessage: INTERRUPTED_MESSAGE })
      // R4.5: a scratch org deletion reached a Final_Status.
      if (op.kind === 'scratch_delete') invalidateQuota(op.parentOrg)
      // R9.4: an interrupted deletion may have removed the sandbox.
      if (op.kind === 'sandbox_delete') invalidateSandboxList(op.parentOrg)
      swept.push(op.id)
    }
    return swept
  }

  // -- Pass ---------------------------------------------------------------

  async function runPass(): Promise<void> {
    if (sweepPending) {
      await sweepInterrupted()
      sweepPending = false
      deps.onSwept?.()
    }
    const at = now()
    const current = mode()
    const due: (OrgOperation & { kind: PolledKind })[] = []
    for (const op of await storage().orgOperations.listActive(current)) {
      const kind = op.kind
      if (op.mode !== current || op.status !== 'running' || op.jobRef === null || !isPolledKind(kind)) continue
      const polled = { ...op, kind }
      if (isDue(polled, at)) due.push(polled)
    }
    const results = await Promise.allSettled(due.map((op) => poll(op, at)))
    for (const result of results) {
      if (result.status === 'rejected') log('Could not record an org operation result.', result.reason)
    }
  }

  function tick(): Promise<void> {
    if (pass === null && !shouldTick()) return Promise.resolve()
    pass ??= runPass()
      .catch((error) => log('Could not read running org operations.', error))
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
    sweepInterrupted,
    get running() {
      return timer !== null
    },
  }
}

// --- Process-wide monitor ----------------------------------------------------

const MONITOR_KEY = Symbol.for('opendeploy.orgOperationMonitor')
const SWEPT_KEY = Symbol.for('opendeploy.orgOperationSweepDone')
type MonitorHolder = { [MONITOR_KEY]?: OrgOperationMonitor; [SWEPT_KEY]?: boolean }
const holder = globalThis as MonitorHolder

/**
 * Starts the process-wide OrgOperationMonitor, or returns the one already
 * running. The startup sweep runs once per process, on the first tick after
 * the first start, even when the monitor is stopped and started again.
 */
export function startOrgOperationMonitor(deps: OrgOperationMonitorDeps = {}): OrgOperationMonitor {
  let monitor = holder[MONITOR_KEY]
  if (!monitor) {
    monitor = createOrgOperationMonitor({
      ...deps,
      sweepOnStart: deps.sweepOnStart ?? holder[SWEPT_KEY] !== true,
      onSwept: () => {
        holder[SWEPT_KEY] = true
        deps.onSwept?.()
      },
    })
    holder[MONITOR_KEY] = monitor
  }
  monitor.start()
  return monitor
}

/** Stops and forgets the process-wide OrgOperationMonitor. */
export function stopOrgOperationMonitor(): void {
  holder[MONITOR_KEY]?.stop()
  delete holder[MONITOR_KEY]
}

/** Test hook: stop the monitor and let the next start sweep again. */
export function resetOrgOperationMonitorForTests(): void {
  stopOrgOperationMonitor()
  delete holder[SWEPT_KEY]
}
