// Approval_Request records and the ApprovalService contract (R7, R8).
//
// This module holds the record types the Storage_Interface reads and writes,
// the state machine of an Approval_Request, and the service interface. The
// service implementation (request, evaluate, approve, reject, sweep) builds on
// these types.

import type { StartResult } from '../../lib/deployments/service'
import type { ConfirmResult, PromotionStepResult } from '../../lib/pipeline/promotion-runner'
import { StorageConstraintError } from '../../lib/storage/errors'
import type { Deployment, Storage, TestLevel } from '../../lib/storage/types'
import type { NewAuditEntry } from '../audit'
import type { ClientIdentity } from '../tool'
import {
  bindingHash,
  type ApprovalBinding,
  type ApprovalInvalidation,
  type BindingCapture,
  type CaptureBindingResult,
} from './binding'

export type { ApprovalBinding, ApprovalInvalidation }

export type ApprovalKind = 'deployment' | 'promotion'

/** Stored as snake_case. Only `pending` (and the short-lived `approved`) can change. */
export type ApprovalStatus =
  | 'pending'
  | 'approved'
  | 'consumed'
  | 'rejected'
  | 'expired'
  | 'invalidated'
  | 'canceled'
  | 'failed_to_start'

/**
 * The edges of the approval state machine (design "State machine", R7.15).
 * `pending` moves to `approved` (inside one `approve` call) or to a final
 * status; `approved` moves to `consumed` or `failed_to_start`. Final statuses
 * have no outgoing edge. The diagram's `pending --> pending` loop (a repeated
 * request returning the existing record, R7.6) writes nothing, so it is not a
 * transition here.
 */
export const APPROVAL_TRANSITIONS: Readonly<Record<ApprovalStatus, readonly ApprovalStatus[]>> = {
  pending: ['approved', 'rejected', 'expired', 'invalidated', 'canceled'],
  approved: ['consumed', 'failed_to_start'],
  consumed: [],
  rejected: [],
  expired: [],
  invalidated: [],
  canceled: [],
  failed_to_start: [],
}

/** Statuses that never change once reached. */
export const APPROVAL_FINAL_STATUSES: readonly ApprovalStatus[] = (
  Object.keys(APPROVAL_TRANSITIONS) as ApprovalStatus[]
).filter((status) => APPROVAL_TRANSITIONS[status].length === 0)

/** True when `from -> to` is an edge of the state machine. */
export function canTransitionApproval(from: ApprovalStatus, to: ApprovalStatus): boolean {
  return APPROVAL_TRANSITIONS[from].includes(to)
}

export type ApprovalRequest = {
  /** 'AP' + zero-padded counter, e.g. AP0001. */
  id: string
  kind: ApprovalKind
  status: ApprovalStatus
  binding: ApprovalBinding
  /** sha256 of the canonical JSON of `binding`. */
  bindingHash: string
  clientIdentity: ClientIdentity | null
  agentJobId: string | null
  /** ISO-8601. */
  requestedAt: string
  /** requestedAt + 24 h (R7.3). */
  expiresAt: string
  decidedAt: string | null
  approverChannel: 'ui' | 'mcp-elicitation' | null
  /** Run gate reasons when failed_to_start (R7.10). */
  failureReasons: string[]
  invalidatedBy: ApprovalInvalidation | null
}

/** Fields the caller supplies to `approvals.create`; storage assigns `id` and sets status `pending`. */
export type NewApprovalRequest = Pick<
  ApprovalRequest,
  'kind' | 'binding' | 'bindingHash' | 'clientIdentity' | 'agentJobId' | 'requestedAt' | 'expiresAt'
>

/** Extra conditions `approvals.transition` checks in the same transaction as the status. */
export type ApprovalTransitionGuard = {
  /** ISO-8601. The change applies only when the stored `expiresAt` is later than this. */
  expiresAfter?: string
}

/** Fields `approvals.transition` may set together with the new status. */
export type ApprovalPatch = Partial<
  Pick<ApprovalRequest, 'decidedAt' | 'approverChannel' | 'failureReasons' | 'invalidatedBy' | 'agentJobId'>
> & {
  /** The Client_Identity that approved through elicitation; stored as `approver_client`. */
  approverClient?: string | null
}

// --- Service contract ----------------------------------------------------------

export type RequestApprovalInput = {
  kind: ApprovalKind
  deploymentId: string
  /** Required when `kind` is 'promotion': the promotion whose Promotion_Branch head is bound. */
  promotion?: { projectId: string; promotionId: string }
  client: ClientIdentity | null
  agentJobId: string | null
}

export type RequestApprovalResult =
  /** `created` is false when an identical pending request already existed (R7.6). */
  | { ok: true; request: ApprovalRequest; created: boolean }
  | { ok: false; reason: 'validation_required'; nextAction: 'call validate_deployment' } // R7.2
  | { ok: false; reason: 'not_found' | 'wrong_status' | 'target_not_production' }
  /**
   * The live binding could not be read: the deployment's Local_Project, or the
   * Promotion_Branch head in the promotion's worktree. Nothing is created.
   */
  | { ok: false; reason: 'project_unavailable' | 'branch_unavailable' }

/** Who approved: the OpenDeployer UI, or the MCP elicitation answer of a client (R8.3). */
export type ApprovalChannel = { kind: 'ui' } | { kind: 'mcp-elicitation'; client: ClientIdentity }

export type ApproveResult =
  | { ok: true; request: ApprovalRequest; deployment: Deployment; plan: 'deploy' | 'quick' }
  | { ok: false; reason: 'not_found' | 'not_pending' | 'label_mismatch' | 'expired' }
  | { ok: false; reason: 'invalidated'; invalidatedBy: ApprovalInvalidation }
  /**
   * The live binding could not be re-read (the Local_Project, or the
   * Promotion_Branch head), so it cannot be shown to match. The request stays
   * pending and nothing starts.
   */
  | { ok: false; reason: 'project_unavailable' | 'branch_unavailable' }
  | { ok: false; reason: 'failed_to_start'; request: ApprovalRequest; gateReasons: string[] }

export type RejectResult =
  | { ok: true; request: ApprovalRequest }
  | { ok: false; reason: 'not_found' | 'not_pending' }

export interface ApprovalService {
  /** Creates a pending request for a validated Approval_Gated_Action, or returns the existing identical one (R7.3, R7.6). */
  request(input: RequestApprovalInput): Promise<RequestApprovalResult>
  /** Reads with lazy re-check: expires and invalidates in place before returning (decision 8). */
  get(id: string): Promise<ApprovalRequest | null>
  list(filter?: { status?: ApprovalStatus[]; deploymentId?: string }): Promise<ApprovalRequest[]>
  /** UI path. Typed label, binding re-check, run gate, start. One transaction up to the start call (R7.7 to R7.10). */
  approve(id: string, typedLabel: string, channel: ApprovalChannel): Promise<ApproveResult>
  reject(id: string): Promise<RejectResult>
  /**
   * Hook: re-evaluates every pending request for a deployment, then cancels (channel `system`)
   * those whose deployment is no longer queued or whose promotion is no longer awaiting confirmation.
   * Called from state changes through `lib/approvals/hooks.ts` (R7.12, R7.16).
   */
  recheckForDeployment(deploymentId: string): Promise<void>
  /**
   * Marks every pending request past its expiry as expired (a promotion's
   * Pipeline_Run fails with "approval expired"), and resolves requests left
   * `approved` for more than APPROVED_STALE_MS by a crash before the start.
   * Called by the sweep. Returns the number of requests expired.
   */
  expireDue(): Promise<number>
}

// --- Implementation ------------------------------------------------------------

/** How long a pending request stays valid (R7.3). */
export const APPROVAL_TTL_MS = 24 * 60 * 60 * 1000

const AUDIT_SUMMARY_MAX = 500

/** The reason a rejected promotion's Pipeline_Run fails with (R7.11). */
export const REJECTED_RUN_REASON = 'rejected by the Local_User'

/** The reason an expired promotion approval's Pipeline_Run fails with (R7.13). */
export const EXPIRED_RUN_REASON = 'approval expired'

/** A request `approved` for longer than this was interrupted between approval and start (R7.10). */
export const APPROVED_STALE_MS = 60_000

/** The failure reason of a request the sweep resolves as interrupted (R7.10). */
export const INTERRUPTED_REASON = 'interrupted before start'

/** The existing services an approval hands the action to once it is accepted or rejected. */
export type ApprovalRunner = {
  /** `deploymentService.start`: the run gate, then the deploy (quick deploy when eligible). */
  startDeployment(id: string, options: { typedLabel: string; testLevel: TestLevel }): Promise<StartResult>
  /** `PromotionRunner.confirm`: `awaiting_confirmation` -> `deploying` through the same gate. */
  confirmPromotion(projectId: string, promotionId: string, typedLabel: string): Promise<ConfirmResult>
  /** `PromotionRunner.failRun`: ends a promotion waiting for confirmation with a failed run. */
  failRun(projectId: string, promotionId: string, reason: string): Promise<PromotionStepResult>
}

export type ApprovalServiceDeps = {
  storage: () => Storage
  /** Epoch milliseconds. */
  now: () => number
  /** Reads the live Approval_Binding (`createBindingCapture`). */
  capture: BindingCapture
  /** Defaults to the process-wide deployment service and promotion runner. */
  runner?: ApprovalRunner
}

/** The runner for the running app: process-wide deployment service and promotion runner. */
export function defaultApprovalRunner(): ApprovalRunner {
  return {
    startDeployment: async (id, options) =>
      (await import('../../lib/deployments/service')).getDeploymentService().start(id, options),
    confirmPromotion: async (projectId, promotionId, typedLabel) =>
      (await import('../../lib/pipeline/promotion-runner')).getPromotionRunner().confirm(projectId, promotionId, typedLabel),
    failRun: async (projectId, promotionId, reason) =>
      (await import('../../lib/pipeline/promotion-runner')).getPromotionRunner().failRun(projectId, promotionId, reason),
  }
}

/** The expiry of a request made at `requestedAtMs`: exactly 24 hours later (R7.3). */
export function approvalExpiry(requestedAtMs: number): string {
  return new Date(requestedAtMs + APPROVAL_TTL_MS).toISOString()
}

/**
 * The first bound value that differs between the stored binding and the live
 * capture, in the order selection, validation, target, test level, branch
 * commit; `deployment_gone` when the deployment or promotion no longer exists.
 * Null when the binding still matches, or when the live values cannot be read
 * right now (the request stays pending; `approve` re-captures and refuses).
 */
export function findInvalidation(
  stored: ApprovalBinding,
  storedHash: string,
  live: CaptureBindingResult,
): ApprovalInvalidation | null {
  if (!live.ok) {
    switch (live.reason) {
      case 'not_found':
        return 'deployment_gone'
      case 'validation_required':
        return live.live.selectionHash !== stored.selectionHash ? 'selection' : 'validation'
      default:
        return null
    }
  }
  const current = live.binding
  if (bindingHash(current) === storedHash) return null
  if (current.selectionHash !== stored.selectionHash) return 'selection'
  if (current.validationId !== stored.validationId) return 'validation'
  if (current.targetEnvironmentId !== stored.targetEnvironmentId || current.targetLabel !== stored.targetLabel) {
    return 'target'
  }
  if (current.testLevel !== stored.testLevel) return 'test_level'
  if (current.promotion?.branchCommit !== stored.promotion?.branchCommit) return 'branch_commit'
  // The hash differs but no compared value does: the bound record is not the one stored.
  return 'deployment_gone'
}

function clip(text: string): string {
  return text.length <= AUDIT_SUMMARY_MAX ? text : `${text.slice(0, AUDIT_SUMMARY_MAX - 1)}…`
}

/** An approval lifecycle entry for the Agent_Activity_Log, written with the status change (R23.3). */
function approvalAudit(
  event: NonNullable<NewAuditEntry['approvalEvent']>,
  channel: NonNullable<NewAuditEntry['channel']>,
  at: string,
  fields: {
    approvalId: string | null
    binding: ApprovalBinding
    client: ClientIdentity | null
    jobId: string | null
    summary: string
  },
): NewAuditEntry {
  return {
    kind: 'approval',
    at,
    transport: null,
    sessionId: null,
    clientName: fields.client?.name ?? null,
    clientVersion: fields.client?.version ?? null,
    toolName: null,
    category: null,
    approvalEvent: event,
    channel,
    outcome: 'ok',
    errorCode: null,
    argumentsJson: '{}',
    argumentsTruncated: false,
    durationMs: null,
    environmentIds: [fields.binding.targetEnvironmentId],
    projectId: fields.binding.promotion?.projectId ?? null,
    deploymentId: fields.binding.deploymentId,
    promotionId: fields.binding.promotion?.promotionId ?? null,
    pipelineRunId: null,
    storyId: null,
    approvalId: fields.approvalId,
    jobId: fields.jobId,
    summary: clip(fields.summary),
  }
}

function invalidationSummary(id: string, changed: ApprovalInvalidation): string {
  return changed === 'deployment_gone'
    ? `Approval ${id} was invalidated because its deployment or promotion no longer exists.`
    : `Approval ${id} no longer matches the deployment (${changed.replace('_', ' ')} changed).`
}

export function createApprovalService(deps: ApprovalServiceDeps): ApprovalService {
  const storage = () => deps.storage()
  const runner = deps.runner ?? defaultApprovalRunner()

  /** Compare-and-set from `pending`; on a miss, returns the stored row as it is now. */
  async function settle(
    request: ApprovalRequest,
    to: 'expired' | 'invalidated',
    patch: ApprovalPatch,
    audit: NewAuditEntry,
  ): Promise<ApprovalRequest> {
    const next = await storage().approvals.transition(request.id, ['pending'], to, patch, audit)
    if (next) return next
    return (await storage().approvals.get(request.id)) ?? request
  }

  /**
   * Lazy re-check (decision 8): a pending request past its expiry becomes
   * `expired` (R7.13); otherwise one whose binding no longer matches live
   * state becomes `invalidated` with the first changed field (R7.12).
   */
  async function evaluate(request: ApprovalRequest): Promise<ApprovalRequest> {
    if (request.status !== 'pending') return request
    const nowMs = deps.now()
    const at = new Date(nowMs).toISOString()
    const base = { approvalId: request.id, binding: request.binding, client: null, jobId: request.agentJobId }

    if (nowMs >= Date.parse(request.expiresAt)) {
      const audit = approvalAudit('expired', 'system', at, {
        ...base,
        summary: `Approval ${request.id} expired after 24 hours.`,
      })
      const next = await storage().approvals.transition(request.id, ['pending'], 'expired', {}, audit)
      if (!next) return (await storage().approvals.get(request.id)) ?? request
      // This call made the change, so it ends the promotion's run (R7.13); the
      // sweep never sees a request that is no longer pending. A failure here
      // must not break the read: the stored expiry stands either way.
      const ref = request.binding.promotion
      if (ref) {
        try {
          await runner.failRun(ref.projectId, ref.promotionId, EXPIRED_RUN_REASON)
        } catch {
          // The run is left for the Local_User to cancel from the pipeline screen.
        }
      }
      return next
    }

    const ref = request.binding.promotion
    const live = await deps.capture.captureBinding(
      request.binding.deploymentId,
      ref ? { projectId: ref.projectId, promotionId: ref.promotionId } : undefined,
    )
    const changed = findInvalidation(request.binding, request.bindingHash, live)
    if (!changed) return request
    return settle(
      request,
      'invalidated',
      { invalidatedBy: changed },
      approvalAudit('invalidated', 'system', at, {
        ...base,
        summary: invalidationSummary(request.id, changed),
      }),
    )
  }

  async function isProductionTarget(deployment: Deployment): Promise<boolean> {
    if (deployment.targetOrgType === 'production') return true
    const environment = await storage().environments.get(deployment.targetEnvId)
    return environment?.orgType === 'production'
  }

  async function request(input: RequestApprovalInput): Promise<RequestApprovalResult> {
    const deployment = await storage().deployments.get(input.deploymentId)
    if (!deployment) return { ok: false, reason: 'not_found' }

    let promotionRef: { projectId: string; promotionId: string } | undefined
    let promotionState: string | null = null
    if (input.kind === 'promotion') {
      if (!input.promotion) return { ok: false, reason: 'not_found' }
      const promotion = await storage().promotions.get(input.promotion.projectId, input.promotion.promotionId)
      if (!promotion || promotion.deploymentId !== deployment.id) return { ok: false, reason: 'not_found' }
      promotionRef = { projectId: promotion.projectId, promotionId: promotion.id }
      promotionState = promotion.state
    }

    if (!(await isProductionTarget(deployment))) return { ok: false, reason: 'target_not_production' }
    // The approval leaves the deployment queued until the start (R7.10, R7.11); a promotion waits at confirmation.
    if (deployment.status !== 'queued') return { ok: false, reason: 'wrong_status' }
    if (promotionRef && promotionState !== 'awaiting_confirmation') return { ok: false, reason: 'wrong_status' }

    const captured = await deps.capture.captureBinding(deployment.id, promotionRef)
    if (!captured.ok) {
      switch (captured.reason) {
        case 'validation_required':
          return { ok: false, reason: 'validation_required', nextAction: 'call validate_deployment' }
        case 'not_found':
          return { ok: false, reason: 'not_found' }
        default:
          return { ok: false, reason: captured.reason }
      }
    }

    const binding = captured.binding
    const hash = bindingHash(binding)

    // R7.6: an identical pending request is returned as it is, once it has been re-checked.
    const existing = await storage().approvals.findPendingByBinding(hash)
    if (existing) {
      const checked = await evaluate(existing)
      if (checked.status === 'pending') return { ok: true, request: checked, created: false }
    }

    const nowMs = deps.now()
    const requestedAt = new Date(nowMs).toISOString()
    const audit = approvalAudit('created', 'agent', requestedAt, {
      approvalId: null,
      binding,
      client: input.client,
      jobId: input.agentJobId,
      summary: `Approval requested to ${input.kind === 'promotion' ? 'promote' : 'deploy'} to ${binding.targetLabel}.`,
    })
    try {
      const created = await storage().approvals.create(
        {
          kind: input.kind,
          binding,
          bindingHash: hash,
          clientIdentity: input.client ? { name: input.client.name, version: input.client.version } : null,
          agentJobId: input.agentJobId,
          requestedAt,
          expiresAt: approvalExpiry(nowMs),
        },
        audit,
      )
      return { ok: true, request: created, created: true }
    } catch (error) {
      // A concurrent identical request won the insert (R7.6).
      if (error instanceof StorageConstraintError && error.constraint === 'approval_pending_exists') {
        const winner = await storage().approvals.findPendingByBinding(hash)
        if (winner) return { ok: true, request: winner, created: false }
      }
      throw error
    }
  }

  async function get(id: string): Promise<ApprovalRequest | null> {
    const stored = await storage().approvals.get(id)
    return stored ? evaluate(stored) : null
  }

  async function list(filter: { status?: ApprovalStatus[]; deploymentId?: string } = {}): Promise<ApprovalRequest[]> {
    const stored = await storage().approvals.list(filter)
    const evaluated: ApprovalRequest[] = []
    for (const item of stored) evaluated.push(await evaluate(item))
    // A row the re-check just moved out of a requested status is no longer part of the answer.
    return filter.status ? evaluated.filter((item) => filter.status!.includes(item.status)) : evaluated
  }

  /**
   * Eager re-check after a stored change (decision 8, R7.12, R7.16). Each
   * pending request is evaluated first, so an expiry or a changed binding is
   * recorded as such. A request still pending whose action can no longer be
   * approved is then canceled with channel `system`: the deployment is no
   * longer `queued` (a start from the screens, R7.16), or a promotion is no
   * longer awaiting confirmation. Only `pending` rows change, so a request that
   * `approve` has already moved to `approved` is never touched here.
   */
  async function recheckForDeployment(deploymentId: string): Promise<void> {
    const pending = await list({ status: ['pending'], deploymentId })
    if (pending.length === 0) return
    const deployment = await storage().deployments.get(deploymentId)
    // A missing deployment was already recorded as `deployment_gone` by `evaluate`.
    if (!deployment) return
    for (const request of pending) {
      const ref = request.binding.promotion
      let ended = deployment.status !== 'queued'
      if (!ended && ref) {
        const promotion = await storage().promotions.get(ref.projectId, ref.promotionId)
        ended = !promotion || promotion.state !== 'awaiting_confirmation'
      }
      if (!ended) continue
      const at = new Date(deps.now()).toISOString()
      const why =
        deployment.status !== 'queued'
          ? `its deployment is now ${deployment.status}`
          : `its promotion ${ref!.promotionId} is no longer awaiting confirmation`
      await storage().approvals.transition(
        request.id,
        ['pending'],
        'canceled',
        { decidedAt: at },
        approvalAudit('canceled', 'system', at, {
          approvalId: request.id,
          binding: request.binding,
          client: null,
          jobId: request.agentJobId,
          summary: `Approval ${request.id} was canceled because ${why}.`,
        }),
      )
    }
  }

  /** The ApproveResult for a request that is no longer pending. */
  function notPending(request: ApprovalRequest): ApproveResult {
    if (request.status === 'expired') return { ok: false, reason: 'expired' }
    if (request.status === 'invalidated') {
      return { ok: false, reason: 'invalidated', invalidatedBy: request.invalidatedBy ?? 'deployment_gone' }
    }
    return { ok: false, reason: 'not_pending' }
  }

  /** What `deploymentService.start` or `PromotionRunner.confirm` reported, as one outcome. */
  type StartOutcome = { started: true; plan: 'deploy' | 'quick' } | { started: false; reasons: string[]; message: string }

  async function startAction(request: ApprovalRequest, typedLabel: string): Promise<StartOutcome> {
    const { binding } = request
    const ref = binding.promotion
    if (!ref) {
      const started = await runner.startDeployment(binding.deploymentId, { typedLabel, testLevel: binding.testLevel })
      if (started.ok) return { started: true, plan: started.plan }
      const reasons = started.reason === 'gate_failed' ? [...started.reasons] : [started.reason]
      return { started: false, reasons, message: started.message }
    }
    const confirmed = await runner.confirmPromotion(ref.projectId, ref.promotionId, typedLabel)
    if (!confirmed.ok) {
      const message =
        confirmed.reason === 'project_busy'
          ? `This project is busy: ${confirmed.heldBy.operation} is in progress.`
          : confirmed.message
      return { started: false, reasons: [confirmed.reason], message }
    }
    // `confirm` is ok:true also when the promotion ended (read its state).
    const state = confirmed.promotion.state
    if (state === 'failed' || state === 'canceled') {
      return {
        started: false,
        reasons: [`promotion_${state}`],
        message: `Promotion ${ref.promotionId} ${state} instead of deploying.`,
      }
    }
    const deployment = await storage().deployments.get(binding.deploymentId)
    return { started: true, plan: deployment?.validation.quickDeployEligible ? 'quick' : 'deploy' }
  }

  /**
   * UI or elicitation path (R7.7 to R7.10, R8.3). The typed label must equal
   * the bound label byte for byte. The binding is re-captured and compared with
   * the stored hash, then `pending -> approved` is one compare-and-set
   * transaction that also requires `expires_at > now`. The capture reads files
   * and Git, so it runs before that transaction; the run gate, which compares
   * the validation with the current selection again, is the second check.
   */
  async function approve(id: string, typedLabel: string, channel: ApprovalChannel): Promise<ApproveResult> {
    const stored = await storage().approvals.get(id)
    if (!stored) return { ok: false, reason: 'not_found' }
    const request = await evaluate(stored)
    if (request.status !== 'pending') return notPending(request)
    if (typedLabel !== request.binding.targetLabel) return { ok: false, reason: 'label_mismatch' }

    const ref = request.binding.promotion
    const live = await deps.capture.captureBinding(
      request.binding.deploymentId,
      ref ? { projectId: ref.projectId, promotionId: ref.promotionId } : undefined,
    )
    if (!live.ok || bindingHash(live.binding) !== request.bindingHash) {
      const changed = findInvalidation(request.binding, request.bindingHash, live)
      if (!changed) {
        // Unreadable right now: the request stays pending, and nothing starts.
        const reason = !live.ok && live.reason === 'branch_unavailable' ? 'branch_unavailable' : 'project_unavailable'
        return { ok: false, reason }
      }
      const at = new Date(deps.now()).toISOString()
      const settled = await settle(
        request,
        'invalidated',
        { invalidatedBy: changed },
        approvalAudit('invalidated', 'system', at, {
          approvalId: request.id,
          binding: request.binding,
          client: null,
          jobId: request.agentJobId,
          summary: invalidationSummary(request.id, changed),
        }),
      )
      return notPending(settled)
    }

    const client = channel.kind === 'mcp-elicitation' ? channel.client : null
    const base = { approvalId: request.id, binding: request.binding, client, jobId: request.agentJobId }
    const approvedAt = new Date(deps.now()).toISOString()
    const approved = await storage().approvals.transition(
      request.id,
      ['pending'],
      'approved',
      {
        decidedAt: approvedAt,
        approverChannel: channel.kind,
        approverClient: client ? `${client.name}/${client.version}` : null,
      },
      approvalAudit('approved', channel.kind, approvedAt, {
        ...base,
        summary:
          channel.kind === 'ui'
            ? `Approval ${request.id} approved in OpenDeployer for ${request.binding.targetLabel}.`
            : `Approval ${request.id} approved through ${client!.name} for ${request.binding.targetLabel}.`,
      }),
      { expiresAfter: approvedAt },
    )
    if (!approved) {
      // Another writer moved it first, or the expiry passed since the read.
      const latest = await storage().approvals.get(request.id)
      if (!latest) return { ok: false, reason: 'not_found' }
      return notPending(await evaluate(latest))
    }

    let outcome: StartOutcome
    try {
      outcome = await startAction(approved, typedLabel)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      outcome = { started: false, reasons: ['start_error'], message }
    }

    if (outcome.started) {
      const consumed =
        (await storage().approvals.transition(request.id, ['approved'], 'consumed', {
          decidedAt: approvedAt,
          approverChannel: channel.kind,
        })) ?? approved
      const deployment = await storage().deployments.get(request.binding.deploymentId)
      if (!deployment) throw new Error(`Deployment ${request.binding.deploymentId} disappeared after it started.`)
      return { ok: true, request: consumed, deployment, plan: outcome.plan }
    }

    const failedAt = new Date(deps.now()).toISOString()
    const failed =
      (await storage().approvals.transition(
        request.id,
        ['approved'],
        'failed_to_start',
        { failureReasons: outcome.reasons },
        approvalAudit('failed_to_start', channel.kind, failedAt, {
          ...base,
          summary: `Approval ${request.id} was accepted but the deployment did not start: ${outcome.message}`,
        }),
      )) ?? (await storage().approvals.get(request.id)) ?? approved
    return { ok: false, reason: 'failed_to_start', request: failed, gateReasons: outcome.reasons }
  }

  /**
   * UI path (R7.11). The deployment stays queued; a promotion's run fails with
   * the reason "rejected by the Local_User".
   */
  async function reject(id: string): Promise<RejectResult> {
    const stored = await storage().approvals.get(id)
    if (!stored) return { ok: false, reason: 'not_found' }
    const request = await evaluate(stored)
    if (request.status !== 'pending') return { ok: false, reason: 'not_pending' }

    const at = new Date(deps.now()).toISOString()
    const rejected = await storage().approvals.transition(
      request.id,
      ['pending'],
      'rejected',
      { decidedAt: at },
      approvalAudit('rejected', 'ui', at, {
        approvalId: request.id,
        binding: request.binding,
        client: null,
        jobId: request.agentJobId,
        summary: `Approval ${request.id} rejected in OpenDeployer.`,
      }),
    )
    if (!rejected) return { ok: false, reason: 'not_pending' }

    const ref = request.binding.promotion
    if (ref) await runner.failRun(ref.projectId, ref.promotionId, REJECTED_RUN_REASON)
    return { ok: true, request: rejected }
  }

  /**
   * A request left `approved` by a crash between approval and start (design
   * "approve" sequence, R7.10): `consumed` when the deployment is running or
   * final, otherwise `failed_to_start` with "interrupted before start", and
   * the deployment stays queued.
   */
  async function resolveInterrupted(request: ApprovalRequest, at: string): Promise<void> {
    const deployment = await storage().deployments.get(request.binding.deploymentId)
    if (deployment && deployment.status !== 'draft' && deployment.status !== 'queued') {
      // As in `approve`, `consumed` writes no lifecycle entry: `approved` already did.
      await storage().approvals.transition(request.id, ['approved'], 'consumed')
      return
    }
    await storage().approvals.transition(
      request.id,
      ['approved'],
      'failed_to_start',
      { failureReasons: [INTERRUPTED_REASON] },
      approvalAudit('failed_to_start', 'system', at, {
        approvalId: request.id,
        binding: request.binding,
        client: null,
        jobId: request.agentJobId,
        summary: `Approval ${request.id} was accepted but the deployment was interrupted before start.`,
      }),
    )
  }

  /**
   * The sweep (design "Expiry, enforced lazily and by a sweep", R7.10, R7.13).
   * Every row is handled on its own, so one failure does not hold back the
   * rest; the first error is rethrown at the end for the caller to log.
   */
  async function expireDue(): Promise<number> {
    const nowMs = deps.now()
    const at = new Date(nowMs).toISOString()
    let expired = 0
    let firstError: unknown = null
    const keep = (error: unknown) => {
      firstError ??= error
    }

    for (const request of await storage().approvals.dueForExpiry(at)) {
      try {
        const next = await storage().approvals.transition(
          request.id,
          ['pending'],
          'expired',
          {},
          approvalAudit('expired', 'system', at, {
            approvalId: request.id,
            binding: request.binding,
            client: null,
            jobId: request.agentJobId,
            summary: `Approval ${request.id} expired after 24 hours.`,
          }),
        )
        if (!next) continue
        expired++
        // The deployment stays queued; a promotion's run ends as failed.
        const ref = request.binding.promotion
        if (ref) await runner.failRun(ref.projectId, ref.promotionId, EXPIRED_RUN_REASON)
      } catch (error) {
        keep(error)
      }
    }

    for (const request of await storage().approvals.list({ status: ['approved'] })) {
      const approvedAt = request.decidedAt ? Date.parse(request.decidedAt) : Number.NaN
      // A row with no usable approval time is resolved as well: it cannot be in progress.
      if (Number.isFinite(approvedAt) && nowMs - approvedAt <= APPROVED_STALE_MS) continue
      try {
        await resolveInterrupted(request, at)
      } catch (error) {
        keep(error)
      }
    }

    if (firstError !== null) throw firstError
    return expired
  }

  return {
    request,
    get,
    list,
    approve,
    reject,
    recheckForDeployment,
    expireDue,
  }
}
