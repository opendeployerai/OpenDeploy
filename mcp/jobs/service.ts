// Agent_Jobs (R16): the record types the Storage_Interface reads and writes,
// and the AgentJobService.
//
// - `start` writes the row (`phase: 'starting'`), runs the operation in the
//   background, and races it against START_RACE_MS, so a tool returns within
//   5 seconds (R16.1). A run that settles later records its outcome on the
//   same row. The row's heartbeat is renewed every JOB_HEARTBEAT_MS while the
//   run is in flight in this process.
// - `view` reads the row and its linked records and folds them (`foldJob`).
//   A row of the other mode reads as absent (R26.4).
// - `sweep` marks stale rows failed; the lease owner runs it (`sweep.ts`).
// - `wait` reads the view every WAIT_POLL_MS until it is final, awaiting
//   approval, or the timeout passes (R16.3 to R16.5). It writes nothing; its
//   `onProgress` feeds `createProgressReporter` (`progress.ts`, R16.6).
//
// - `cancel` requests cancellation through the same calls the screens make
//   (R16.10): the deployment service's `cancelValidation` for validation jobs
//   and `cancel` for deployment jobs (plus `pending -> canceled` on a pending
//   approval of the same Client_Identity), `PromotionRunner.cancel` for
//   promotion jobs, and an
//   abort for retrieve and compare jobs: the AbortController when the run is
//   in flight here, otherwise `cancelRequested` on the row, which the owning
//   process polls every CANCEL_POLL_MS. The returned view is the fold of the
//   fresh records, so it shows `canceled` only once a record says so.
//
// - `shutdown` (stdio, R1.10, R16.9) waits up to SHUTDOWN_GRACE_MS for this
//   process's retrieve and compare runs, aborts what is left, stores those rows
//   `canceled` with JOB_STOPPED_NEXT_ACTION and no Error_Code, and releases
//   their Project_Locks. Validation, deployment, and promotion rows are left to
//   the Job_Monitor of the next lease owner (R16.8).
//
// `cancel` and `shutdown` build on `local`, the registry of runs in flight in
// this process with the AbortController each run's handle carries.

import { randomBytes, randomUUID } from 'node:crypto'

import { getConfig } from '../../lib/config'
import type { CancelResult, CancelValidationResult } from '../../lib/deployments/service'
import type { Deployment, OrgSourceMode, Storage } from '../../lib/storage/types'
import { JOB_RESULT_MAX_BYTES } from '../../lib/storage/agent-rules'
import type { PromotionStepResult } from '../../lib/pipeline/promotion-runner'
import type { PipelineRun } from '../../lib/pipeline/types'
import { addresses as currentAddresses, type Addresses } from '../addresses'
import type { ApprovalRequest } from '../approvals/service'
import type { NewAuditEntry } from '../audit'
import { toToolError, type ErrorCode, type ErrorSource } from '../errors'
import { redactResult } from '../redact'
import type { ClientIdentity, ToolContext } from '../tool'
import { foldJob, isFinalJobStatus, JOB_STALE_MS, type FoldedJob, type JobLinked } from './fold'

export type AgentJobKind = 'retrieve' | 'compare' | 'validation' | 'deployment' | 'promotion'
/** The derived status of a job. `awaiting_approval` is never stored. */
export type AgentJobStatus = 'running' | 'awaiting_approval' | 'succeeded' | 'failed' | 'canceled'
export type AgentJobPhase = 'starting' | 'tracking' | 'done'
export type AgentJobStoredStatus = 'running' | 'succeeded' | 'failed' | 'canceled'

/** Result of a retrieve or compare job: a JSON object, redacted, at most 16 KB. */
export type JobResult = Record<string, unknown>

/** The records a job links to. */
export type JobLinks = {
  deploymentId: string | null
  /** The CLI job this row tracks, for kind 'validation'. */
  validationJobId: string | null
  promotionId: string | null
  projectId: string | null
  pipelineRunId: string | null
  approvalId: string | null
}

export type AgentJobRecord = JobLinks & {
  /** 'job_' + 12 base32 characters. */
  id: string
  kind: AgentJobKind
  mode: OrgSourceMode
  /** 'starting' while the starter process still runs the first call. */
  phase: AgentJobPhase
  /** The process that started it (random per process, as the lease ownerId). */
  ownerId: string
  /** Epoch ms, renewed every 5 s while phase is 'starting' or the job is local work. */
  heartbeatAt: number
  /** Polled by local retrieve and compare work every 2 s. */
  cancelRequested: boolean
  /** Retrieve and compare only. */
  step: string | null
  progress: { done: number; total: number | null } | null
  /** Authoritative for retrieve and compare, fallback otherwise. */
  storedStatus: AgentJobStoredStatus
  result: JobResult | null
  errorCode: ErrorCode | null
  errorMessage: string | null
  clientName: string | null
  clientVersion: string | null
  sessionId: string | null
  createdAt: string
  updatedAt: string
  finishedAt: string | null
}

/** Fields the caller supplies to `agentJobs.create`; storage sets `updatedAt` from `createdAt`. */
export type NewAgentJob = Omit<AgentJobRecord, 'updatedAt'>

/** Fields `agentJobs.update` may change. Storage sets `updatedAt`. */
export type AgentJobPatch = Pick<
  AgentJobRecord,
  | 'phase'
  | 'heartbeatAt'
  | 'cancelRequested'
  | 'deploymentId'
  | 'validationJobId'
  | 'promotionId'
  | 'projectId'
  | 'pipelineRunId'
  | 'approvalId'
  | 'step'
  | 'progress'
  | 'storedStatus'
  | 'result'
  | 'errorCode'
  | 'errorMessage'
  | 'finishedAt'
>

// --- Service ---------------------------------------------------------------------

/** R16.1: a tool waits at most this long for the operation; 1 s of margin under 5 s. */
export const START_RACE_MS = 4_000
/** The row's heartbeat is renewed this often while its run is in flight here. */
export const JOB_HEARTBEAT_MS = 5_000

/** Kinds whose row is the record (no cross-process domain record). */
export const LOCAL_JOB_KINDS: ReadonlySet<AgentJobKind> = new Set<AgentJobKind>(['retrieve', 'compare'])

export type AgentJobView = {
  id: string
  kind: AgentJobKind
  /** Derived by `foldJob`. */
  status: AgentJobStatus
  step: string | null
  progress: {
    components: [number, number] | null
    tests: [number, number] | null
    done?: number
    total?: number | null
  }
  deploymentId: string | null
  promotionId: string | null
  approvalId: string | null
  pipelineRunId: string | null
  /** Present when status is final. */
  result: JobResult | null
  error: { errorCode: ErrorCode; message: string; nextAction: string } | null
  nextAction: string | null
  /** The deployment, promotion, approval, or project screen. */
  address: string
  startedAt: string
  finishedAt: string | null
}

export type JobProgressUpdate = { step?: string | null; done?: number; total?: number | null }

/** What a run receives. `signal` aborts on cancel or shutdown (local work). */
export type JobHandle = {
  id: string
  setLinks(links: Partial<JobLinks>): Promise<void>
  progress(update: JobProgressUpdate): Promise<void>
  signal: AbortSignal
}

export type JobRunOutcome = { ok: true; result?: JobResult } | { ok: false; failure: ErrorSource }

export type StartJobInput = {
  kind: AgentJobKind
  links?: Partial<JobLinks>
  ctx: { session: Pick<ToolContext['session'], 'id' | 'client'> }
}

export type StartedJob =
  /** The run settled inside the window; `outcome` holds its failure source for the tool error. */
  | { settledEarly: true; job: AgentJobView; outcome: JobRunOutcome }
  /** Still running; the tool returns the job id with `running`. */
  | { settledEarly: false; job: AgentJobView }

/** A run in flight in this process. */
export type LocalJob = {
  id: string
  kind: AgentJobKind
  controller: AbortController
  /** Stored as the canceled row's message (the view's next action) when the run is aborted. */
  cancelMessage: string | null
  /** Resolves once the outcome is recorded. Never rejects. */
  settled: Promise<void>
}

/** The runs in flight in this process, for same-process cancel and stdio shutdown. */
export interface LocalJobRegistry {
  get(id: string): LocalJob | undefined
  list(): LocalJob[]
  /**
   * Aborts a run in flight here. For retrieve and compare, the row is then
   * stored `canceled` with `message` when the run settles. False when absent.
   */
  abort(id: string, message?: string | null): boolean
}

// --- wait (R16.3 to R16.6) ----------------------------------------------------------

/** R16.4: `wait_for_job` accepts 1 to 120 seconds, default 50. */
export const WAIT_DEFAULT_S = 50
export const WAIT_MIN_S = 1
export const WAIT_MAX_S = 120
/** The job is read again this often while a wait runs. */
export const WAIT_POLL_MS = 1_000
/** R16.5: the next action of a wait that timed out. */
export const WAIT_AGAIN_NEXT_ACTION = 'call wait_for_job again'

/** The wait's timeout in milliseconds: the default when absent, clamped to 1 to 120 seconds. */
export function waitTimeoutMs(timeoutSeconds?: number | null): number {
  const s = typeof timeoutSeconds === 'number' && Number.isFinite(timeoutSeconds) ? timeoutSeconds : WAIT_DEFAULT_S
  return Math.min(WAIT_MAX_S, Math.max(WAIT_MIN_S, s)) * 1_000
}

/** Thrown when the caller's signal aborts a wait. No response is sent, and the job is untouched. */
export class WaitAborted extends Error {
  constructor() {
    super('The wait was aborted.')
    this.name = 'WaitAborted'
  }
}

export type WaitReason = 'settled' | 'awaiting_approval' | 'timeout'

export type WaitResult = {
  job: AgentJobView
  /** True only for succeeded, failed, and canceled. */
  settled: boolean
  reason: WaitReason
  waitedSeconds: number
  /** The job's next action; the approval next action; or "call wait_for_job again" on timeout. */
  nextAction: string | null
}

export type WaitOptions = {
  /** Defaults to WAIT_DEFAULT_S; clamped to WAIT_MIN_S..WAIT_MAX_S. */
  timeoutMs?: number
  signal?: AbortSignal
  /** Epoch milliseconds. Defaults to the service's clock. */
  now?: () => number
  /** Resolves after `ms`; may reject when `signal` aborts. Defaults to a timer. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  /** Called with each running view the wait reads (see `createProgressReporter`). */
  onProgress?: (job: AgentJobView) => unknown
}

function timerSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new WaitAborted())
    const onAbort = () => {
      clearTimeout(timer)
      reject(new WaitAborted())
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

// --- cancel (R16.10, R6.13) ---------------------------------------------------------

/** Local retrieve and compare runs read their row's `cancelRequested` this often. */
export const CANCEL_POLL_MS = 2_000
/** The next action of a cancel the org, runner, or owning process has not confirmed yet. */
export const CANCEL_WAIT_NEXT_ACTION = 'call wait_for_job'

/** The caller's session: its Client_Identity decides whether a pending approval may be withdrawn. */
export type CancelJobContext = { session: Pick<ToolContext['session'], 'id' | 'client' | 'transport'> }

export type CancelJobOutcome =
  /**
   * `requested` is false when nothing was asked: the job was already final
   * (its view unchanged), or its pending approval belongs to another client.
   * `nextAction` is "call wait_for_job" while the job still shows running.
   */
  | { ok: true; job: AgentJobView; requested: boolean; nextAction: string | null }
  | { ok: false; reason: 'not_found' }
  /** The cancel call refused (for example a deployment with no job id yet); `failure` maps to the tool error. */
  | { ok: false; reason: 'cancel_failed'; job: AgentJobView; failure: ErrorSource }

/** True when both identities are present and equal (the rule of `cancel_approval_request`, R15.2). */
export function sameClientIdentity(a: ClientIdentity | null | undefined, b: ClientIdentity | null | undefined): boolean {
  return !!a && !!b && a.name === b.name && a.version === b.version
}

// --- shutdown (R1.10, R16.8, R16.9) -------------------------------------------------

/** R16.9: local retrieve and compare runs get this long after stdin closes. */
export const SHUTDOWN_GRACE_MS = 10_000
/** After the abort, how long shutdown waits for a run to record its own outcome before writing it. */
export const SHUTDOWN_ABORT_SETTLE_MS = 1_000
/** R16.9: the message (and the view's next action) of a run canceled by the stdio shutdown. */
export const JOB_STOPPED_NEXT_ACTION = 'the OpenDeployer MCP process stopped; start the operation again'

export type ShutdownOptions = {
  /** Defaults to SHUTDOWN_GRACE_MS. */
  graceMs?: number
}

export type ShutdownResult = {
  /** Local runs that settled on their own inside the grace period. */
  finished: string[]
  /** Local runs aborted at the end of the grace period and stored `canceled`. */
  canceled: string[]
}

export interface AgentJobService {
  /** Creates the row, runs `run` in the background, and returns within START_RACE_MS. */
  start(input: StartJobInput, run: (job: JobHandle) => Promise<JobRunOutcome>): Promise<StartedJob>
  /** Null when the row is absent or belongs to the other mode (R26.4). */
  view(id: string): Promise<AgentJobView | null>
  /**
   * Reads the job every WAIT_POLL_MS until it is final, reaches
   * `awaiting_approval`, or the timeout passes. Never sleeps past the timeout.
   * Writes nothing. Null when the job is absent (`not_found`). Throws
   * `WaitAborted` when `signal` aborts.
   */
  wait(id: string, options?: WaitOptions): Promise<WaitResult | null>
  /**
   * Requests cancellation through the same path as the screens and returns the
   * folded view of the fresh records. A final job returns its view unchanged.
   */
  cancel(id: string, ctx: CancelJobContext): Promise<CancelJobOutcome>
  /** Marks stale rows failed. Run by the lease owner every 30 s. Returns the count. */
  sweep(): Promise<number>
  /**
   * stdio shutdown: waits up to `graceMs` for this process's retrieve and
   * compare runs, then aborts the rest, stores them `canceled` with
   * JOB_STOPPED_NEXT_ACTION and no Error_Code, and releases their
   * Project_Locks. Other kinds are untouched (R16.8). Idempotent: a second
   * call returns the first call's promise.
   */
  shutdown(options?: ShutdownOptions): Promise<ShutdownResult>
  readonly local: LocalJobRegistry
  readonly ownerId: string
}

type TimerHandle = unknown

export type AgentJobServiceDeps = {
  storage: () => Storage
  /** Defaults to `config.orgSource`. */
  mode?: () => OrgSourceMode
  /** Epoch milliseconds. Defaults to `Date.now`. */
  now?: () => number
  /** Defaults to the current Web_App origin's addresses. */
  addresses?: () => Addresses
  /** Random per process. Defaults to `crypto.randomUUID()`. */
  ownerId?: string
  /** Defaults to `newJobId`. */
  newId?: () => string
  setTimeout?: (cb: () => void, ms: number) => TimerHandle
  clearTimeout?: (handle: TimerHandle) => void
  setInterval?: (cb: () => void, ms: number) => TimerHandle
  clearInterval?: (handle: TimerHandle) => void
  /** Where write failures and unrecognized thrown errors are logged. Defaults to stderr. */
  stderr?: (line: string) => void
  /** `deploymentService.cancel`. Defaults to the process-wide deployment service. */
  cancelDeployment?: (deploymentId: string) => Promise<CancelResult>
  /** `deploymentService.cancelValidation`. Defaults to the process-wide deployment service. */
  cancelValidation?: (deploymentId: string) => Promise<CancelValidationResult>
  /** `PromotionRunner.cancel`. Defaults to the process-wide promotion runner. */
  cancelPromotion?: (projectId: string, promotionId: string) => Promise<PromotionStepResult>
  /**
   * Backstop after shutdown aborts runs: releases every Project_Lock this
   * process holds. Defaults to `releaseAllProjectLocks`.
   */
  releaseProjectLocks?: () => Promise<void>
}

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567'

/** 'job_' + 12 base32 characters (60 random bits). */
export function newJobId(bytes: (n: number) => Uint8Array = randomBytes): string {
  const raw = bytes(8)
  let out = ''
  let buffer = 0
  let held = 0
  for (const byte of raw) {
    buffer = ((buffer << 8) | byte) & 0xffff
    held += 8
    while (held >= 5 && out.length < 12) {
      out += BASE32[(buffer >> (held - 5)) & 31]
      held -= 5
    }
  }
  return `job_${out}`
}

const EMPTY_LINKS: JobLinks = {
  deploymentId: null,
  validationJobId: null,
  promotionId: null,
  projectId: null,
  pipelineRunId: null,
  approvalId: null,
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

/** Redacts a result and replaces one over the 16 KB cap with a marker the row can hold. */
export function storableResult(result: JobResult | undefined | null): JobResult | null {
  if (result === undefined || result === null) return null
  const redacted = redactResult(result)
  const size = utf8Bytes(JSON.stringify(redacted))
  return size > JOB_RESULT_MAX_BYTES ? { truncated: true, sizeBytes: size } : redacted
}

/** The active step of a deployment's stored progress. */
function deploymentStep(deployment: Deployment | null): string | null {
  const steps = deployment?.progress
  if (!steps || steps.length === 0) return null
  const active = steps.find((s) => s.state === 'active' || s.state === 'failed' || s.state === 'canceled')
  return (active ?? steps[steps.length - 1]).label
}

function onlyLinks(patch: Partial<JobLinks>): Partial<JobLinks> {
  const out: Partial<JobLinks> = {}
  for (const key of Object.keys(EMPTY_LINKS) as (keyof JobLinks)[]) {
    if (patch[key] !== undefined) out[key] = patch[key]
  }
  return out
}

export function createAgentJobService(deps: AgentJobServiceDeps): AgentJobService {
  const storage = () => deps.storage()
  const mode = deps.mode ?? (() => getConfig().orgSource)
  const now = deps.now ?? Date.now
  const addresses = deps.addresses ?? currentAddresses
  const ownerId = deps.ownerId ?? randomUUID()
  const newId = deps.newId ?? (() => newJobId())
  const startTimeout = deps.setTimeout ?? ((cb, ms) => setTimeout(cb, ms))
  const stopTimeout = deps.clearTimeout ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>))
  const startInterval = deps.setInterval ?? ((cb, ms) => setInterval(cb, ms))
  const stopInterval = deps.clearInterval ?? ((h) => clearInterval(h as ReturnType<typeof setInterval>))
  const stderr = deps.stderr ?? ((line: string) => void process.stderr.write(`${line}\n`))
  const iso = () => new Date(now()).toISOString()
  // Imported lazily: the domain services are heavy and some of them import this module's types.
  const cancelDeployment =
    deps.cancelDeployment ??
    (async (deploymentId: string) => (await import('../../lib/deployments/service')).getDeploymentService().cancel(deploymentId))
  const cancelValidation =
    deps.cancelValidation ??
    (async (deploymentId: string) =>
      (await import('../../lib/deployments/service')).getDeploymentService().cancelValidation(deploymentId))
  const cancelPromotion =
    deps.cancelPromotion ??
    (async (projectId: string, promotionId: string) =>
      (await import('../../lib/pipeline/promotion-runner')).getPromotionRunner().cancel(projectId, promotionId))
  const releaseProjectLocks =
    deps.releaseProjectLocks ?? (async () => (await import('../../lib/projects/lock')).releaseAllProjectLocks())

  const inFlight = new Map<string, LocalJob>()
  const local: LocalJobRegistry = {
    get: (id) => inFlight.get(id),
    list: () => [...inFlight.values()],
    abort(id, message = null) {
      const job = inFlight.get(id)
      if (!job) return false
      job.cancelMessage = message
      job.controller.abort()
      return true
    },
  }

  const logWrite = (what: string, id: string, error: unknown) =>
    stderr(`[agent-jobs] Could not ${what} job ${id}: ${error instanceof Error ? error.message : String(error)}`)

  function unref(handle: TimerHandle): void {
    ;(handle as { unref?: () => void } | null)?.unref?.()
  }

  async function readLinked(s: Storage, record: AgentJobRecord): Promise<JobLinked> {
    const [deployment, pipelineRun] = await Promise.all([
      record.deploymentId ? s.deployments.get(record.deploymentId) : Promise.resolve(null),
      record.pipelineRunId ? s.pipelineRuns.get(record.pipelineRunId) : Promise.resolve(null),
    ])
    return { deployment, pipelineRun, approval: await readApproval(s, record, pipelineRun) }
  }

  /** The Approval_Request named by the row, or the newest one bound to its deployment or Promotion since it started. */
  async function readApproval(s: Storage, record: AgentJobRecord, run: PipelineRun | null): Promise<ApprovalRequest | null> {
    if (record.approvalId) return s.approvals.get(record.approvalId)
    if (record.kind !== 'deployment' && record.kind !== 'promotion') return null
    const deploymentId = record.deploymentId ?? run?.deploymentId ?? null
    if (deploymentId === null) return null
    const candidates = (await s.approvals.list({ deploymentId })).filter((a) =>
      record.kind === 'deployment'
        ? a.kind === 'deployment'
        : a.kind === 'promotion' && a.binding.promotion?.promotionId === record.promotionId,
    )
    return (
      candidates.find((a) => a.agentJobId === record.id) ??
      candidates.find((a) => a.agentJobId === null && a.requestedAt >= record.createdAt) ??
      null
    )
  }

  function linkedFinishedAt(linked: JobLinked, kind: AgentJobKind): string | null {
    if (kind === 'validation') return linked.deployment?.validation.finishedAt ?? null
    if (kind === 'deployment') return linked.deployment?.finishedAt ?? null
    if (kind === 'promotion') return linked.pipelineRun?.finishedAt ?? null
    return null
  }

  function address(record: AgentJobRecord, linked: JobLinked, folded: FoldedJob, approvalId: string | null): string {
    const a = addresses()
    if (folded.status === 'awaiting_approval' && approvalId) return a.approval(approvalId)
    const projectId = record.projectId ?? linked.pipelineRun?.projectId ?? null
    const promotionId = record.promotionId ?? linked.pipelineRun?.promotionId ?? null
    if (record.kind === 'promotion' && projectId && promotionId) return a.promotion(projectId, promotionId)
    if (record.deploymentId) return a.deployment(record.deploymentId)
    if (projectId) return a.project(projectId)
    return a.origin
  }

  function toView(record: AgentJobRecord, linked: JobLinked, folded: FoldedJob): AgentJobView {
    const final = isFinalJobStatus(folded.status)
    const approvalId = record.approvalId ?? linked.approval?.id ?? null
    const step =
      record.kind === 'validation' || record.kind === 'deployment'
        ? (deploymentStep(linked.deployment) ?? record.step)
        : record.step
    return {
      id: record.id,
      kind: record.kind,
      status: folded.status,
      step,
      progress: {
        components: null,
        tests: null,
        ...(record.progress ? { done: record.progress.done, total: record.progress.total } : {}),
      },
      deploymentId: record.deploymentId,
      promotionId: record.promotionId ?? linked.pipelineRun?.promotionId ?? null,
      approvalId,
      pipelineRunId: record.pipelineRunId,
      result: final ? record.result : null,
      error: folded.error
        ? { errorCode: folded.error.errorCode, message: folded.error.message, nextAction: folded.error.nextAction }
        : null,
      nextAction: folded.nextAction,
      address: address(record, linked, folded, approvalId),
      startedAt: record.createdAt,
      finishedAt: final ? (record.finishedAt ?? linkedFinishedAt(linked, record.kind)) : null,
    }
  }

  async function foldRecord(s: Storage, record: AgentJobRecord): Promise<AgentJobView> {
    const linked = await readLinked(s, record)
    return toView(record, linked, foldJob(record, linked, { now: now(), addresses: addresses() }))
  }

  async function view(id: string): Promise<AgentJobView | null> {
    const s = storage()
    const record = await s.agentJobs.get(id)
    if (!record || record.mode !== mode()) return null
    return foldRecord(s, record)
  }

  /** Writes the run's outcome on its row, unless the row was already finished (by the sweep). */
  async function recordOutcome(id: string, kind: AgentJobKind, outcome: JobRunOutcome, job: LocalJob): Promise<void> {
    const s = storage()
    const current = await s.agentJobs.get(id)
    if (!current || current.storedStatus !== 'running') return
    const isLocal = LOCAL_JOB_KINDS.has(kind)
    let patch: Partial<AgentJobPatch>
    if (isLocal && job.controller.signal.aborted) {
      // Cancellation is not a failure: no Error_Code; the message is the view's next action (R16.9).
      patch = { phase: 'done', storedStatus: 'canceled', errorCode: null, errorMessage: job.cancelMessage, finishedAt: iso() }
    } else if (outcome.ok) {
      const result = storableResult(outcome.result)
      patch = isLocal
        ? { phase: 'done', storedStatus: 'succeeded', result, finishedAt: iso() }
        : // The linked record (deployment, Pipeline_Run) is the source of truth from here on.
          { phase: 'tracking', ...(result ? { result } : {}) }
    } else {
      const failure = toToolError(outcome.failure, { stderr })
      patch = { phase: 'done', storedStatus: 'failed', errorCode: failure.errorCode, errorMessage: failure.message, finishedAt: iso() }
    }
    await s.agentJobs.update(id, patch)
  }

  async function start(input: StartJobInput, run: (job: JobHandle) => Promise<JobRunOutcome>): Promise<StartedJob> {
    const s = storage()
    const createdAt = iso()
    const client = input.ctx.session.client
    const record = await s.agentJobs.create({
      ...EMPTY_LINKS,
      ...onlyLinks(input.links ?? {}),
      id: newId(),
      kind: input.kind,
      mode: mode(),
      phase: 'starting',
      ownerId,
      heartbeatAt: now(),
      cancelRequested: false,
      step: null,
      progress: null,
      storedStatus: 'running',
      result: null,
      errorCode: null,
      errorMessage: null,
      clientName: client?.name ?? null,
      clientVersion: client?.version ?? null,
      sessionId: input.ctx.session.id,
      createdAt,
      finishedAt: null,
    })
    const id = record.id
    const controller = new AbortController()
    let finished = false

    const handle: JobHandle = {
      id,
      signal: controller.signal,
      setLinks: async (links) => {
        const patch = onlyLinks(links)
        if (Object.keys(patch).length > 0) await storage().agentJobs.update(id, patch)
      },
      progress: async (update) => {
        if (finished) return
        const patch: Partial<AgentJobPatch> = {}
        if (update.step !== undefined) patch.step = update.step
        if (update.done !== undefined) patch.progress = { done: update.done, total: update.total ?? null }
        if (Object.keys(patch).length > 0) await storage().agentJobs.update(id, patch)
      },
    }

    const heartbeat = startInterval(() => {
      if (finished) return
      storage()
        .agentJobs.heartbeat(id, ownerId, now())
        .catch((error) => logWrite('renew the heartbeat of', id, error))
    }, JOB_HEARTBEAT_MS)
    unref(heartbeat)

    // Local work polls its row for a cancel requested by another process (R16.10).
    const cancelPoll: TimerHandle = LOCAL_JOB_KINDS.has(input.kind)
      ? startInterval(() => {
          if (finished || controller.signal.aborted) return
          storage()
            .agentJobs.get(id)
            .then((current) => {
              if (current?.cancelRequested && !finished) local.abort(id, null)
            })
            .catch((error) => logWrite('read the cancel request of', id, error))
        }, CANCEL_POLL_MS)
      : null
    if (cancelPoll !== null) unref(cancelPoll)

    let resolveSettled!: () => void
    const job: LocalJob = {
      id,
      kind: input.kind,
      controller,
      cancelMessage: null,
      settled: new Promise<void>((resolve) => (resolveSettled = resolve)),
    }
    inFlight.set(id, job)

    const outcome: Promise<JobRunOutcome> = Promise.resolve()
      .then(() => run(handle))
      .catch((error: unknown): JobRunOutcome => ({ ok: false, failure: { from: 'thrown', error } }))
      .then(async (result) => {
        try {
          await recordOutcome(id, input.kind, result, job)
        } catch (error) {
          logWrite('record the outcome of', id, error)
        } finally {
          finished = true
          stopInterval(heartbeat)
          if (cancelPoll !== null) stopInterval(cancelPoll)
          inFlight.delete(id)
          resolveSettled()
        }
        return result
      })

    let timer: TimerHandle = null
    const window = new Promise<null>((resolve) => {
      timer = startTimeout(() => resolve(null), START_RACE_MS)
      unref(timer)
    })
    const early = await Promise.race([outcome.then((o) => ({ o })), window])
    stopTimeout(timer)

    const current = (await s.agentJobs.get(id)) ?? record
    const folded = await foldRecord(s, current)
    return early ? { settledEarly: true, job: folded, outcome: early.o } : { settledEarly: false, job: folded }
  }

  async function sweep(): Promise<number> {
    const s = storage()
    const at = now()
    let failed = 0
    for (const record of await s.agentJobs.listActive()) {
      if (at - record.heartbeatAt <= JOB_STALE_MS) continue
      // Only rows kept alive by a heartbeat: a starter still running, or local work.
      if (record.phase !== 'starting' && !LOCAL_JOB_KINDS.has(record.kind)) continue
      try {
        const linked = await readLinked(s, record)
        const folded = foldJob(record, linked, { now: at, addresses: addresses() })
        // A starting row whose linked record shows the work handed off stays running (R16.8).
        if (folded.status !== 'failed' || folded.error === null) continue
        await s.agentJobs.update(record.id, {
          phase: 'done',
          storedStatus: 'failed',
          errorCode: folded.error.errorCode,
          errorMessage: folded.error.message,
          finishedAt: new Date(at).toISOString(),
        })
        failed += 1
      } catch (error) {
        logWrite('sweep', record.id, error)
      }
    }
    return failed
  }

  async function wait(id: string, options: WaitOptions = {}): Promise<WaitResult | null> {
    const clock = options.now ?? now
    const sleep = options.sleep ?? timerSleep
    const signal = options.signal
    const timeoutMs = Math.min(WAIT_MAX_S * 1_000, Math.max(WAIT_MIN_S * 1_000, options.timeoutMs ?? WAIT_DEFAULT_S * 1_000))
    const startedAt = clock()
    const deadline = startedAt + timeoutMs
    const done = (job: AgentJobView, reason: WaitReason): WaitResult => ({
      job,
      settled: reason === 'settled',
      reason,
      waitedSeconds: Math.max(0, Math.round((clock() - startedAt) / 100) / 10),
      nextAction: reason === 'timeout' ? WAIT_AGAIN_NEXT_ACTION : job.nextAction,
    })

    for (;;) {
      if (signal?.aborted) throw new WaitAborted()
      const job = await view(id)
      if (job === null) return null
      if (isFinalJobStatus(job.status)) return done(job, 'settled')
      if (job.status === 'awaiting_approval') return done(job, 'awaiting_approval')
      if (options.onProgress) await options.onProgress(job)
      const remaining = deadline - clock()
      if (remaining <= 0) return done(job, 'timeout')
      if (signal?.aborted) throw new WaitAborted()
      try {
        await sleep(Math.min(WAIT_POLL_MS, remaining), signal)
      } catch (error) {
        if (signal?.aborted) throw new WaitAborted()
        throw error
      }
    }
  }

  /** A cancel the linked record cannot take yet: the job has not linked it. */
  function notLinkedYet(what: string): ErrorSource {
    return {
      from: 'service',
      failure: { ok: false, reason: 'no_job', message: `The job has not linked its ${what} yet. Try again in a moment.` },
    }
  }

  /** `pending -> canceled` on the job's approval, with the audit entry in the same transaction (channel `agent`). */
  async function cancelApproval(s: Storage, record: AgentJobRecord, approval: ApprovalRequest, ctx: CancelJobContext): Promise<void> {
    const at = iso()
    const client = ctx.session.client
    const audit: NewAuditEntry = {
      kind: 'approval',
      at,
      transport: ctx.session.transport,
      sessionId: ctx.session.id,
      clientName: client?.name ?? null,
      clientVersion: client?.version ?? null,
      toolName: null,
      category: null,
      approvalEvent: 'canceled',
      channel: 'agent',
      outcome: 'ok',
      errorCode: null,
      argumentsJson: '{}',
      argumentsTruncated: false,
      durationMs: null,
      environmentIds: [approval.binding.targetEnvironmentId],
      projectId: approval.binding.promotion?.projectId ?? null,
      deploymentId: approval.binding.deploymentId,
      promotionId: approval.binding.promotion?.promotionId ?? null,
      pipelineRunId: null,
      storyId: null,
      approvalId: approval.id,
      jobId: record.id,
      summary: `Approval ${approval.id} was canceled by the agent through cancel_job ${record.id}.`,
    }
    // Compare-and-set on `pending`: a decision made meanwhile in the UI stands.
    await s.approvals.transition(approval.id, ['pending'], 'canceled', { decidedAt: at }, audit)
  }

  async function cancel(id: string, ctx: CancelJobContext): Promise<CancelJobOutcome> {
    const s = storage()
    const record = await s.agentJobs.get(id)
    if (!record || record.mode !== mode()) return { ok: false, reason: 'not_found' }
    const before = await foldRecord(s, record)
    // Idempotent: a final job is returned as it is (R16.10).
    if (isFinalJobStatus(before.status)) return { ok: true, job: before, requested: false, nextAction: before.nextAction }

    const refused = async (failure: ErrorSource): Promise<CancelJobOutcome> => ({
      ok: false,
      reason: 'cancel_failed',
      job: (await view(id)) ?? before,
      failure,
    })

    switch (record.kind) {
      case 'validation':
      case 'deployment': {
        if (before.status === 'awaiting_approval' && before.approvalId) {
          // The deployment stays queued while its approval is pending; withdrawing the approval cancels the job.
          const approval = await s.approvals.get(before.approvalId)
          if (approval && approval.status === 'pending') {
            if (!sameClientIdentity(approval.clientIdentity, ctx.session.client)) {
              return {
                ok: true,
                job: before,
                requested: false,
                nextAction: `approval ${approval.id} was requested by another client; ask the Local_User to reject it in OpenDeployer at ${before.address}`,
              }
            }
            await cancelApproval(s, record, approval, ctx)
            break
          }
        }
        if (record.deploymentId === null) return refused(notLinkedYet('deployment'))
        // The deployment is draft or queued while it validates, so a validation has its own cancel.
        const result =
          record.kind === 'validation' ? await cancelValidation(record.deploymentId) : await cancelDeployment(record.deploymentId)
        if (!result.ok) return refused({ from: 'service', failure: result, deploymentId: record.deploymentId })
        break
      }
      case 'promotion': {
        const run = record.pipelineRunId ? await s.pipelineRuns.get(record.pipelineRunId) : null
        const projectId = record.projectId ?? run?.projectId ?? null
        const promotionId = record.promotionId ?? run?.promotionId ?? null
        if (projectId === null || promotionId === null) return refused(notLinkedYet('promotion'))
        // The Environment_Branch is never changed (LPVC R14.7).
        const result = await cancelPromotion(projectId, promotionId)
        if (!result.ok) return refused({ from: 'promotion', failure: result, promotionId })
        break
      }
      case 'retrieve':
      case 'compare': {
        // Same process: abort now. Another process: its run polls the row every CANCEL_POLL_MS.
        if (!local.abort(id, null)) await s.agentJobs.update(id, { cancelRequested: true })
        break
      }
    }

    const after = (await view(id)) ?? before
    return {
      ok: true,
      job: after,
      requested: true,
      nextAction: isFinalJobStatus(after.status) ? after.nextAction : CANCEL_WAIT_NEXT_ACTION,
    }
  }

  /** Resolves true when every promise settled within `ms`, false when the timer fired first. */
  function settledWithin(promises: Promise<void>[], ms: number): Promise<boolean> {
    if (promises.length === 0) return Promise.resolve(true)
    let timer: TimerHandle = null
    const timeout = new Promise<false>((resolve) => {
      timer = startTimeout(() => resolve(false), ms)
      unref(timer)
    })
    return Promise.race([Promise.all(promises).then(() => true as const), timeout]).finally(() => stopTimeout(timer))
  }

  let shuttingDown: Promise<ShutdownResult> | null = null

  async function runShutdown(graceMs: number): Promise<ShutdownResult> {
    const tracked = local.list().filter((job) => LOCAL_JOB_KINDS.has(job.kind))
    await settledWithin(
      tracked.map((job) => job.settled),
      graceMs,
    )
    const left = tracked.filter((job) => inFlight.get(job.id) === job)
    const finished = tracked.filter((job) => !left.includes(job)).map((job) => job.id)
    if (left.length === 0) return { finished, canceled: [] }

    // Same AbortController as cancel_job; recordOutcome stores the row canceled with the message.
    for (const job of left) local.abort(job.id, JOB_STOPPED_NEXT_ACTION)
    await settledWithin(
      left.map((job) => job.settled),
      SHUTDOWN_ABORT_SETTLE_MS,
    )

    // A run that ignored the abort: write the canceled row ourselves. Its later
    // recordOutcome sees a finished row and leaves it.
    const s = storage()
    for (const job of left) {
      if (inFlight.get(job.id) !== job) continue
      try {
        const current = await s.agentJobs.get(job.id)
        if (current?.storedStatus !== 'running') continue
        await s.agentJobs.update(job.id, {
          phase: 'done',
          storedStatus: 'canceled',
          errorCode: null,
          errorMessage: JOB_STOPPED_NEXT_ACTION,
          finishedAt: iso(),
        })
      } catch (error) {
        logWrite('cancel at shutdown', job.id, error)
      }
    }

    // The runs' withLock releases their Project_Locks; this frees any a run still holds.
    try {
      await releaseProjectLocks()
    } catch (error) {
      stderr(`[agent-jobs] Could not release the Project_Locks at shutdown: ${error instanceof Error ? error.message : String(error)}`)
    }
    return { finished, canceled: left.map((job) => job.id) }
  }

  function shutdown(options: ShutdownOptions = {}): Promise<ShutdownResult> {
    shuttingDown ??= runShutdown(Math.max(0, options.graceMs ?? SHUTDOWN_GRACE_MS))
    return shuttingDown
  }

  return { start, view, wait, cancel, sweep, shutdown, local, ownerId }
}
