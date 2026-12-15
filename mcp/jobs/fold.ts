// The Agent_Job status fold (R16.2, R16.10, R7.4, R14.9).
//
// `foldJob` derives one job's status from its row and the freshly read records
// it links to. It is pure: the caller reads the deployment, Approval_Request,
// and Pipeline_Run, and passes the current time. The fold follows the design's
// table in "Agent_Jobs and `wait_for_job`":
//
// - `validation`: `deployment.validation`, superseded when its job id changed.
// - `deployment`: `deployment.status` and the Approval_Request bound to it.
// - `promotion`: `PipelineRun.status`, plus a pending approval bound to the Promotion.
// - `retrieve`, `compare`: the stored status, `failed` once the heartbeat is stale.
//
// `awaiting_approval` is never stored; it comes only from a pending
// Approval_Request bound to the job's deployment or Promotion. A final linked
// record (succeeded, failed, canceled) always gives that final status, whatever
// the heartbeat, so final statuses are absorbing.
//
// Staleness: a `starting` row whose heartbeat is more than 30 s old is
// `failed` when nothing yet shows that the work was handed off (no linked
// record, a deployment still queued without an approval, a validation or run
// not yet linked). A validation, deployment, or Pipeline_Run the linked record
// shows as running is tracked by the Job_Monitor (R16.8), so it stays running.

import { VALIDATION_CANCELED_MESSAGE } from '../../lib/deployment-types'
import type { RunGateReason } from '../../lib/deployments/run-gate'
import type { PipelineRun } from '../../lib/pipeline/types'
import type { Deployment } from '../../lib/storage/types'
import type { Addresses } from '../addresses'
import type { ApprovalRequest } from '../approvals/service'
import { toToolError, type ErrorCode, type ToolFailure } from '../errors'
import type { AgentJobRecord, AgentJobStatus } from './service'

/** A heartbeat older than this means the process running the job stopped. */
export const JOB_STALE_MS = 30_000

/** Reason and next action of a job whose process stopped (design "Error handling"). */
export const JOB_STALE_MESSAGE = 'the process running it stopped'
export const JOB_STALE_NEXT_ACTION = 'start the operation again'

/** R14.9: the next action of a blocked promotion. */
export const MERGE_CONFLICT_NEXT_ACTION =
  'resolve the conflict on the Promotion_Branch, commit, then call retry_promotion'

/** Next action of a failure recorded on the row without a recovery step of its own. */
export const STORED_FAILURE_NEXT_ACTION = 'read the error message, fix the cause, then start the operation again'

/** The records a job links to, freshly read by the caller. Null when absent or not linked. */
export type JobLinked = {
  deployment: Deployment | null
  approval: ApprovalRequest | null
  pipelineRun: PipelineRun | null
}

export type FoldOptions = {
  /** Epoch milliseconds. */
  now: number
  /** Builds the approval screen address for the `awaiting_approval` next action. */
  addresses: Pick<Addresses, 'approval'>
}

export type FoldedJob = {
  status: AgentJobStatus
  /** Set exactly when `status` is `failed`. */
  error: ToolFailure | null
  /** For `awaiting_approval`, failures (the error's next action), and canceled rows with a stored message. */
  nextAction: string | null
}

const FINAL: ReadonlySet<AgentJobStatus> = new Set(['succeeded', 'failed', 'canceled'])

/** True for `succeeded`, `failed`, and `canceled`. */
export function isFinalJobStatus(status: AgentJobStatus): boolean {
  return FINAL.has(status)
}

const RUN_GATE_REASONS: ReadonlySet<string> = new Set<RunGateReason>([
  'not_queued',
  'source_removed',
  'source_unavailable',
  'target_removed',
  'target_unavailable',
  'target_busy',
  'validation_required',
  'validation_stale',
  'confirmation_mismatch',
])

const running = (): FoldedJob => ({ status: 'running', error: null, nextAction: null })
const succeeded = (): FoldedJob => ({ status: 'succeeded', error: null, nextAction: null })
const canceled = (nextAction: string | null = null): FoldedJob => ({ status: 'canceled', error: null, nextAction })
const failed = (error: ToolFailure): FoldedJob => ({ status: 'failed', error, nextAction: error.nextAction })

function fail(errorCode: ErrorCode, message: string, nextAction: string, details?: Record<string, unknown>): FoldedJob {
  return failed(details ? { errorCode, message, nextAction, details } : { errorCode, message, nextAction })
}

function isStale(record: AgentJobRecord, now: number): boolean {
  return now - record.heartbeatAt > JOB_STALE_MS
}

function staleFailure(record: AgentJobRecord): FoldedJob {
  return fail('internal_error', `Job ${record.id} failed: ${JOB_STALE_MESSAGE}.`, JOB_STALE_NEXT_ACTION, { jobId: record.id })
}

/** The failure recorded on the row by the service when the run settled. */
function storedFailure(record: AgentJobRecord): FoldedJob {
  return fail(
    record.errorCode ?? 'internal_error',
    record.errorMessage ?? `Job ${record.id} failed.`,
    STORED_FAILURE_NEXT_ACTION,
    { jobId: record.id },
  )
}

/**
 * The row's own status: authoritative for retrieve and compare, and the
 * fallback for linked kinds before the linked record decides. A running row
 * with a stale heartbeat is failed.
 */
function fromStored(record: AgentJobRecord, now: number): FoldedJob {
  switch (record.storedStatus) {
    case 'succeeded':
      return succeeded()
    case 'failed':
      return storedFailure(record)
    case 'canceled':
      // R16.9: a stdio-shutdown cancel stores its message as the next action. Not an error.
      return canceled(record.errorMessage)
    case 'running':
      return isStale(record, now) ? staleFailure(record) : running()
  }
}

/**
 * A linked kind whose linked record does not decide yet. Only a `starting` row
 * can still be running on its own; once the starter is done, the stored
 * outcome stands.
 */
function fromStarting(record: AgentJobRecord, now: number): FoldedJob {
  if (record.storedStatus !== 'running') return fromStored(record, now)
  if (record.phase === 'starting') return isStale(record, now) ? staleFailure(record) : running()
  return fromStored(record, now)
}

/** The linked record the row names is gone. */
function linkedGone(record: AgentJobRecord, kind: string, id: string, now: number): FoldedJob {
  if (record.storedStatus !== 'running') return fromStored(record, now)
  return fail('not_found', `${kind} "${id}" no longer exists.`, 'call the matching list tool to find it', { jobId: record.id })
}

/** The Approval_Request only counts when it is bound to this job's deployment or Promotion. */
function boundApproval(record: AgentJobRecord, approval: ApprovalRequest | null): ApprovalRequest | null {
  if (!approval) return null
  if (record.approvalId !== null && approval.id !== record.approvalId) return null
  if (record.kind === 'deployment') {
    return approval.kind === 'deployment' && approval.binding.deploymentId === record.deploymentId ? approval : null
  }
  if (record.kind === 'promotion') {
    const ref = approval.binding.promotion
    return approval.kind === 'promotion' && ref !== undefined && ref !== null && ref.promotionId === record.promotionId
      ? approval
      : null
  }
  return null
}

function awaitingApproval(approval: ApprovalRequest, options: FoldOptions): FoldedJob {
  return {
    status: 'awaiting_approval',
    error: null,
    nextAction: `ask the user to approve in OpenDeployer at ${options.addresses.approval(approval.id)}`,
  }
}

/** The failure of an approval that ended without starting the action (R7.11 to R7.13, R7.10). */
function approvalFailure(approval: ApprovalRequest, deployment: Deployment | null): FoldedJob | null {
  const approvalId = approval.id
  switch (approval.status) {
    case 'rejected':
      return failed(toToolError({ from: 'approval', result: { reason: 'rejected', approvalId } }))
    case 'expired':
      return failed(toToolError({ from: 'approval', result: { reason: 'expired', approvalId } }))
    case 'invalidated':
      return failed(
        toToolError({
          from: 'approval',
          result: { reason: 'invalidated', approvalId, invalidatedBy: approval.invalidatedBy ?? 'deployment_gone' },
        }),
      )
    case 'failed_to_start': {
      const gateReasons = approval.failureReasons.filter((r): r is RunGateReason => RUN_GATE_REASONS.has(r))
      if (gateReasons.length === 0) {
        const why = approval.failureReasons.length > 0 ? `: ${approval.failureReasons.join(', ')}` : ''
        return fail(
          'internal_error',
          `Approval ${approvalId} was accepted but the action did not start${why}.`,
          'call `get_approval_request` to read why, then call `deploy` again',
          { approvalId, reasons: [...approval.failureReasons] },
        )
      }
      const labels = deployment ? { source: deployment.sourceLabel, target: deployment.targetLabel } : undefined
      return failed(toToolError({ from: 'approval', result: { reason: 'failed_to_start', approvalId, gateReasons, labels } }))
    }
    default:
      return null
  }
}

function validationFailure(record: AgentJobRecord, deployment: Deployment): FoldedJob {
  const { errors, testFailures } = deployment.validation
  return fail(
    record.errorCode ?? 'cli_failed',
    `Validation of deployment "${deployment.name}" failed: ${errors.length} component errors, ${testFailures.length} test failures.`,
    'call `get_deployment` to read the component errors and test failures, fix them, then call `validate_deployment` again',
    { deploymentId: deployment.id, validationJobId: record.validationJobId },
  )
}

function deploymentFailure(record: AgentJobRecord, deployment: Deployment): FoldedJob {
  const why = deployment.failureMessage
    ? `: ${deployment.failureMessage}`
    : `: ${deployment.errors.length} component errors, ${deployment.testFailures.length} test failures`
  return fail(
    record.errorCode ?? 'cli_failed',
    `Deployment "${deployment.name}" failed${why}.`,
    'call `get_deployment` to read the errors, fix them, then validate and deploy again',
    { deploymentId: deployment.id },
  )
}

/** A canceled validation is stored `failed` with VALIDATION_CANCELED_MESSAGE as its only error. */
function isCanceledValidation(validation: Deployment['validation']): boolean {
  return (
    validation.testFailures.length === 0 &&
    validation.errors.length === 1 &&
    validation.errors[0].problem === VALIDATION_CANCELED_MESSAGE
  )
}

function foldValidation(record: AgentJobRecord, linked: JobLinked, now: number): FoldedJob {
  const deployment = linked.deployment
  if (!deployment) {
    return record.deploymentId === null ? fromStarting(record, now) : linkedGone(record, 'Deployment', record.deploymentId, now)
  }
  // The CLI job is not linked yet: the validation on the deployment is not this job's.
  if (record.validationJobId === null) return fromStarting(record, now)
  const validation = deployment.validation
  if (validation.jobId !== record.validationJobId) return canceled() // superseded by a newer validation, or reset
  switch (validation.status) {
    case 'running':
      return running()
    case 'succeeded':
      return succeeded()
    case 'failed':
      return isCanceledValidation(validation) ? canceled() : validationFailure(record, deployment)
    case 'none':
      return canceled()
  }
}

function foldDeployment(record: AgentJobRecord, linked: JobLinked, options: FoldOptions): FoldedJob {
  const deployment = linked.deployment
  if (!deployment) {
    return record.deploymentId === null
      ? fromStarting(record, options.now)
      : linkedGone(record, 'Deployment', record.deploymentId, options.now)
  }
  switch (deployment.status) {
    case 'succeeded':
      return succeeded()
    case 'failed':
      return deploymentFailure(record, deployment)
    case 'canceled':
      return canceled()
    default:
      break
  }
  const approval = boundApproval(record, linked.approval)
  if (approval?.status === 'pending') return awaitingApproval(approval, options)
  if (deployment.status === 'running') return running()
  // queued (or draft): the approval decides when there is one.
  if (approval) {
    if (approval.status === 'canceled') return canceled()
    if (approval.status === 'approved' || approval.status === 'consumed') return running()
    const failure = approvalFailure(approval, deployment)
    if (failure) return failure
  }
  return fromStarting(record, options.now)
}

function blockedFailure(record: AgentJobRecord, run: PipelineRun): FoldedJob {
  const stories = run.mergeResults.filter((m) => m.result === 'conflict').map((m) => m.storyId)
  const reason = stories.length > 0 ? 'conflict' : 'blocked_merge'
  const conflicts = (stories.length > 0 ? stories : run.storyIds).map((storyId) => ({ storyId, files: [] as string[] }))
  const promotionId = record.promotionId ?? run.promotionId
  const mapped = toToolError({ from: 'promotion', failure: { ok: false, reason, message: '', conflicts, promotionId }, promotionId })
  // R14.9: the next action names `retry_promotion` exactly as the requirement states it.
  return failed({ ...mapped, errorCode: 'merge_conflict', nextAction: MERGE_CONFLICT_NEXT_ACTION })
}

function runFailure(record: AgentJobRecord, run: PipelineRun, approval: ApprovalRequest | null, linked: JobLinked): FoldedJob {
  // A rejected, expired, or invalidated approval fails the run (R7.11); report why.
  const fromApproval = approval ? approvalFailure(approval, linked.deployment) : null
  if (fromApproval) return fromApproval
  // Once the run has a deployment, the failing step is a validation or deploy; before, a Git merge.
  const code: ErrorCode = record.errorCode ?? (run.deploymentId !== null ? 'cli_failed' : 'git_failed')
  return fail(
    code,
    record.errorMessage ?? `Pipeline_Run ${run.id} of promotion ${run.promotionId} failed.`,
    'call `get_promotion` to read the run log, fix the cause, then call `retry_promotion`',
    { promotionId: run.promotionId, pipelineRunId: run.id },
  )
}

function foldPromotion(record: AgentJobRecord, linked: JobLinked, options: FoldOptions): FoldedJob {
  const run = linked.pipelineRun
  const approval = boundApproval(record, linked.approval)
  if (run) {
    switch (run.status) {
      case 'succeeded':
        return succeeded()
      case 'canceled':
        return canceled()
      case 'failed':
        return runFailure(record, run, approval, linked)
      case 'blocked':
        return blockedFailure(record, run)
      case 'running':
        return approval?.status === 'pending' ? awaitingApproval(approval, options) : running()
    }
  }
  if (approval?.status === 'pending') return awaitingApproval(approval, options)
  return record.pipelineRunId === null
    ? fromStarting(record, options.now)
    : linkedGone(record, 'Pipeline_Run', record.pipelineRunId, options.now)
}

/**
 * The one status of a job at `options.now` (design "Status fold"). Total over
 * every record and linked state; final linked records are absorbing.
 */
export function foldJob(record: AgentJobRecord, linked: JobLinked, options: FoldOptions): FoldedJob {
  switch (record.kind) {
    case 'validation':
      return foldValidation(record, linked, options.now)
    case 'deployment':
      return foldDeployment(record, linked, options)
    case 'promotion':
      return foldPromotion(record, linked, options)
    case 'retrieve':
    case 'compare':
      return fromStored(record, options.now)
  }
}
