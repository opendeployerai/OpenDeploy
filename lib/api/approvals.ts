/**
 * Server helpers for the approval routes (`app/api/approvals/**`, R25.2 to
 * R25.4): which Approval_Requests belong to the current Org_Data_Source mode,
 * the list and detail views, and the HTTP responses for approve and reject
 * failures.
 *
 * | ApproveResult / RejectResult reason          | Status |
 * |----------------------------------------------|--------|
 * | `not_found` (or another mode's request)      | 404    |
 * | `label_mismatch`                             | 400 `confirmation_mismatch` |
 * | `expired`, `invalidated`, `not_pending`      | 409    |
 * | `project_unavailable`, `branch_unavailable`  | 409 (the request stays pending) |
 * | `failed_to_start`                            | 409 with the run gate reasons |
 *
 * The Local_User owns every request, so Agent_Access levels do not hide any
 * of them here; only the other mode's requests are left out.
 */

import type { NextResponse } from 'next/server'

import type { ApprovalRequest, ApprovalService, ApproveResult, RejectResult } from '../../mcp/approvals/service'
import { toApprovalDetailView, toApprovalView, type ApprovalDetailView, type ApprovalView } from '../approvals/view'
import type { OrgSource } from '../config'
import { describeGateReason } from '../deployments/service'
import type { RunGateReason } from '../deployments/run-gate'
import type { Deployment, Storage } from '../storage/types'
import { jsonError, type ApiErrorBody } from './errors'

const RUN_GATE_REASONS: readonly RunGateReason[] = [
  'not_queued',
  'source_removed',
  'source_unavailable',
  'target_removed',
  'target_unavailable',
  'target_busy',
  'validation_required',
  'validation_stale',
  'confirmation_mismatch',
]

const ASK_AGAIN = 'Ask the agent to request approval again.'

/**
 * True when the request belongs to `mode`: its deployment's mode, or, once the
 * deployment is gone, its target Environment's mode.
 */
export async function approvalInMode(storage: Storage, request: ApprovalRequest, mode: OrgSource): Promise<boolean> {
  const deployment = await storage.deployments.get(request.binding.deploymentId)
  if (deployment) return deployment.mode === mode
  const target = await storage.environments.get(request.binding.targetEnvironmentId)
  return target?.mode === mode
}

/**
 * A request of the current mode, re-checked (expired or invalidated in place)
 * by `approvals.get`; null when it does not exist or belongs to the other mode.
 * The mode is checked on the stored row first, so the other mode's requests are
 * never re-checked from here.
 */
export async function loadApproval(
  storage: Storage,
  approvals: Pick<ApprovalService, 'get'>,
  id: string,
  mode: OrgSource,
): Promise<ApprovalRequest | null> {
  const stored = await storage.approvals.get(id)
  if (!stored || !(await approvalInMode(storage, stored, mode))) return null
  return approvals.get(id)
}

/**
 * The requests of the current mode, newest first, each re-checked first so a
 * pending request past its expiry is listed as expired (and not counted).
 * `statuses` is matched after the re-check.
 */
export async function listApprovals(
  storage: Storage,
  approvals: Pick<ApprovalService, 'get'>,
  mode: OrgSource,
  statuses: readonly ApprovalRequest['status'][] | null,
): Promise<{ request: ApprovalRequest; deployment: Deployment | null }[]> {
  const [stored, deployments, environments] = await Promise.all([
    storage.approvals.list(),
    storage.deployments.list({ mode }),
    storage.environments.list(),
  ])
  const deploymentById = new Map(deployments.map((d) => [d.id, d] as const))
  const envMode = new Map(environments.map((e) => [e.id, e.mode] as const))
  const out: { request: ApprovalRequest; deployment: Deployment | null }[] = []
  for (const row of stored) {
    const deployment = deploymentById.get(row.binding.deploymentId) ?? null
    if (!deployment) {
      // Another mode's deployment, or one that is gone: decide by the target Environment.
      const other = await storage.deployments.get(row.binding.deploymentId)
      if (other || envMode.get(row.binding.targetEnvironmentId) !== mode) continue
    }
    // `get` re-reads and re-checks; a row deleted meanwhile is skipped.
    const request = row.status === 'pending' ? await approvals.get(row.id) : row
    if (!request) continue
    if (statuses && !statuses.includes(request.status)) continue
    out.push({ request, deployment })
  }
  const key = (item: { request: ApprovalRequest }) => `${item.request.requestedAt}|${item.request.id}`
  out.sort((a, b) => (key(a) < key(b) ? 1 : key(a) > key(b) ? -1 : 0))
  return out
}

export async function approvalView(storage: Storage, request: ApprovalRequest): Promise<ApprovalView> {
  return toApprovalView(request, await storage.deployments.get(request.binding.deploymentId))
}

/** The detail view: Changes, validation, test level, quick deploy, and the promotion's stories and branch (R25.3). */
export async function approvalDetailView(storage: Storage, request: ApprovalRequest): Promise<ApprovalDetailView> {
  const deployment = await storage.deployments.get(request.binding.deploymentId)
  const ref = request.binding.promotion
  if (!ref) return toApprovalDetailView({ request, deployment })
  const [record, project, stories] = await Promise.all([
    storage.promotions.get(ref.projectId, ref.promotionId),
    storage.projects.get(ref.projectId),
    storage.userStories.list(ref.projectId),
  ])
  return toApprovalDetailView({
    request,
    deployment,
    promotion: { record, projectLabel: project?.label ?? null, stories },
  })
}

export function approvalNotFound(): NextResponse<ApiErrorBody> {
  return jsonError(404, 'not_found', 'Approval request not found.')
}

function isRunGateReason(code: string): code is RunGateReason {
  return (RUN_GATE_REASONS as readonly string[]).includes(code)
}

/** Each failure reason as `{ code, message }`, worded like the deployment routes' run gate reasons. */
async function startReasons(
  storage: Storage,
  request: ApprovalRequest,
  codes: readonly string[],
): Promise<{ code: string; message: string }[]> {
  const deployment = await storage.deployments.get(request.binding.deploymentId)
  const sourceLabel = deployment?.sourceLabel ?? 'source'
  const targetLabel = request.binding.targetLabel
  let runningName: string | null = null
  if (codes.includes('target_busy') && deployment) {
    const running = (await storage.deployments.list({ mode: deployment.mode })).find(
      (d) => d.status === 'running' && d.targetEnvId === deployment.targetEnvId && d.id !== deployment.id,
    )
    runningName = running?.name ?? null
  }
  return codes.map((code) => ({
    code,
    message: isRunGateReason(code)
      ? describeGateReason(code, { sourceLabel, targetLabel, runningName })
      : code === 'interrupted before start'
        ? 'The deployment was interrupted before it started.'
        : `The deployment did not start (${code}).`,
  }))
}

/** The response for a refused approve (R7.7, R7.10, R25.4). */
export async function approveFailureResponse(
  storage: Storage,
  approvals: Pick<ApprovalService, 'get'>,
  id: string,
  result: Extract<ApproveResult, { ok: false }>,
): Promise<NextResponse<ApiErrorBody>> {
  if (result.reason === 'not_found') return approvalNotFound()
  const current = result.reason === 'failed_to_start' ? result.request : await approvals.get(id)
  const approval = current ? await approvalView(storage, current) : null
  switch (result.reason) {
    case 'label_mismatch':
      return jsonError(
        400,
        'confirmation_mismatch',
        `Type ${current?.binding.targetLabel ?? 'the target label'} exactly to approve.`,
        { approval },
      )
    case 'expired':
      return jsonError(409, 'expired', `This approval request expired. ${ASK_AGAIN}`, { approval })
    case 'invalidated':
      return jsonError(
        409,
        'invalidated',
        `The deployment changed after the agent asked for approval (${result.invalidatedBy.replace('_', ' ')}). ${ASK_AGAIN}`,
        { approval, invalidatedBy: result.invalidatedBy },
      )
    case 'not_pending':
      return jsonError(409, 'not_pending', `This approval request is ${current?.status ?? 'no longer pending'}.`, {
        approval,
        status: current?.status ?? null,
      })
    case 'project_unavailable':
      return jsonError(
        409,
        'project_unavailable',
        "The deployment's project could not be read, so the approval cannot be checked. The request is still pending.",
        { approval },
      )
    case 'branch_unavailable':
      return jsonError(
        409,
        'branch_unavailable',
        'The promotion branch could not be read, so the approval cannot be checked. The request is still pending.',
        { approval },
      )
    case 'failed_to_start':
      return jsonError(
        409,
        'failed_to_start',
        `The approval was accepted, but the deployment did not start. The deployment is still queued. ${ASK_AGAIN}`,
        { approval, reasons: await startReasons(storage, result.request, result.gateReasons) },
      )
  }
}

/** The response for a refused reject (R7.11). */
export async function rejectFailureResponse(
  storage: Storage,
  approvals: Pick<ApprovalService, 'get'>,
  id: string,
  result: Extract<RejectResult, { ok: false }>,
): Promise<NextResponse<ApiErrorBody>> {
  if (result.reason === 'not_found') return approvalNotFound()
  const current = await approvals.get(id)
  return jsonError(409, 'not_pending', `This approval request is ${current?.status ?? 'no longer pending'}.`, {
    approval: current ? await approvalView(storage, current) : null,
    status: current?.status ?? null,
  })
}
