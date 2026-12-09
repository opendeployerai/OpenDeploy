/**
 * The deployment shape the API returns: the stored `Deployment` plus the four
 * steps to display. Client components import this module, so it holds only
 * types and pure functions.
 */

import type { ApprovalRequest, ApprovalStatus } from '../../mcp/approvals/service'
import type { StartedByView } from '../agent/origins'
import { DEPLOY_STEPS, type DeploymentStatus, type StepState, type StepView } from '../deployment-types'
import type { Deployment } from '../storage/types'

/**
 * The status a deployment is shown with. `awaiting_approval` is derived, never
 * stored: the stored status stays `queued` and its `CHECK` constraint is
 * unchanged (R7.4, design key decision 9).
 */
export type DeploymentDisplayStatus = DeploymentStatus | 'awaiting_approval'

export const DEPLOYMENT_DISPLAY_STATUS_LABELS: Record<DeploymentDisplayStatus, string> = {
  draft: 'Draft',
  queued: 'Queued',
  awaiting_approval: 'Production approval',
  running: 'Running',
  succeeded: 'Succeeded',
  failed: 'Failed',
  canceled: 'Canceled',
}

/** The Approval_Request a deployment view shows. `address` is the approval screen path. */
export type DeploymentApprovalView = {
  id: string
  status: ApprovalStatus
  expiresAt: string
  address: string
}

/** The fields of an Approval_Request the view reads. */
export type ApprovalForView = Pick<ApprovalRequest, 'id' | 'status' | 'expiresAt' | 'requestedAt'> & {
  binding: Pick<ApprovalRequest['binding'], 'deploymentId'>
}

export type DeploymentResource = Deployment & {
  /**
   * The hash the run gate compares a validation against right now. Set by the
   * single-deployment route for project and promotion sources, whose hash covers
   * file content on disk; absent means `selectionHash` is current.
   */
  currentSelectionHash?: string
  /** Stored progress when the Job_Monitor has written some, otherwise derived from the status. */
  steps: StepView[]
  /** The pending Approval_Request bound to the deployment, else its latest one, else null. */
  approval: DeploymentApprovalView | null
  /** `awaiting_approval` when queued with a pending Approval_Request, else the stored status. */
  displayStatus: DeploymentDisplayStatus
  /**
   * The Agent that created the deployment, or `null` for the Local_User (R25.5).
   * Set by the deployment routes from `agent_origins`; absent where not looked up.
   */
  startedBy?: StartedByView
}

/** The deployment shape the API and the MCP tools return. */
export type DeploymentView = DeploymentResource

/** The approval screen path. Kept here so client components need no server module. */
export function approvalScreenPath(id: string): string {
  return `/approvals/${encodeURIComponent(id)}`
}

/**
 * The Approval_Request to show for a deployment: the pending one bound to it,
 * otherwise the latest by request time (ties by id). Requests bound to other
 * deployments are ignored.
 */
export function deploymentApproval(
  deploymentId: string,
  approvals: readonly ApprovalForView[],
): DeploymentApprovalView | null {
  const bound = approvals.filter((a) => a.binding.deploymentId === deploymentId)
  if (bound.length === 0) return null
  const latestFirst = [...bound].sort((a, b) =>
    a.requestedAt !== b.requestedAt ? (a.requestedAt < b.requestedAt ? 1 : -1) : a.id < b.id ? 1 : a.id > b.id ? -1 : 0,
  )
  const chosen = latestFirst.find((a) => a.status === 'pending') ?? latestFirst[0]
  return { id: chosen.id, status: chosen.status, expiresAt: chosen.expiresAt, address: approvalScreenPath(chosen.id) }
}

/** `awaiting_approval` exactly when the deployment is queued and its shown approval is pending (R7.4). */
export function deploymentDisplayStatus(
  status: DeploymentStatus,
  approval: Pick<DeploymentApprovalView, 'status'> | null,
): DeploymentDisplayStatus {
  return status === 'queued' && approval?.status === 'pending' ? 'awaiting_approval' : status
}

export function deploymentDisplayStatusLabel(status: DeploymentDisplayStatus): string {
  return DEPLOYMENT_DISPLAY_STATUS_LABELS[status]
}

function uniformSteps(state: StepState): StepView[] {
  return DEPLOY_STEPS.map((label) => ({ label, state }))
}

/** Steps for a deployment with no stored progress. */
export function defaultSteps(status: Deployment['status']): StepView[] {
  switch (status) {
    case 'draft':
    case 'queued':
      return uniformSteps('pending')
    case 'running':
      return DEPLOY_STEPS.map((label, index) => ({ label, state: index === 0 ? 'active' : 'pending' }))
    case 'succeeded':
      return uniformSteps('done')
    case 'failed':
      return DEPLOY_STEPS.map((label, index) => ({ label, state: index === 0 ? 'failed' : 'pending' }))
    case 'canceled':
      return DEPLOY_STEPS.map((label, index) => ({ label, state: index === 0 ? 'canceled' : 'pending' }))
  }
}

/**
 * The view of a stored deployment. `approvals` may hold requests bound to any
 * deployment; only the ones bound to this deployment count.
 */
export function toDeploymentResource(
  deployment: Deployment,
  approvals: readonly ApprovalForView[] = [],
): DeploymentResource {
  const approval = deploymentApproval(deployment.id, approvals)
  return {
    ...deployment,
    steps: deployment.progress ?? defaultSteps(deployment.status),
    approval,
    displayStatus: deploymentDisplayStatus(deployment.status, approval),
  }
}
