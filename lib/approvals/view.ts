/**
 * The Approval_Request shapes the Web_App routes return to the Approvals_Inbox
 * and the approval detail screen (R25.2, R25.3). Client components import this
 * module, so it holds only types and pure functions.
 */

import type { ApprovalInvalidation, ApprovalKind, ApprovalRequest, ApprovalStatus } from '../../mcp/approvals/service'
import type { DeploymentStatus } from '../deployment-types'
import { approvalScreenPath } from '../deployments/view'
import type { Promotion, PromotionState, UserStory } from '../pipeline/types'
import type {
  ComponentError,
  Deployment,
  DeploymentSource,
  OrgType,
  SelectedChange,
  TestFailure,
  TestLevel,
  ValidationStatus,
} from '../storage/types'

/** One row of the Approvals_Inbox (R25.2). */
export type ApprovalView = {
  id: string
  kind: ApprovalKind
  status: ApprovalStatus
  deploymentId: string
  /** The deployment's name, or null when it no longer exists. */
  deploymentName: string | null
  targetEnvironmentId: string
  /** The label the Local_User types to approve (R7.7). */
  targetLabel: string
  testLevel: TestLevel
  /** The Client_Identity that requested it, as the client reported it. */
  requestedBy: { name: string; version: string } | null
  requestedAt: string
  expiresAt: string
  decidedAt: string | null
  approverChannel: ApprovalRequest['approverChannel']
  invalidatedBy: ApprovalInvalidation | null
  failureReasons: string[]
  promotion: { projectId: string; promotionId: string; branchCommit: string } | null
  /** The approval screen path. */
  address: string
}

/** The Check_Only_Validation shown on the detail screen. */
export type ApprovalValidationView = {
  status: ValidationStatus
  jobId: string | null
  testLevel: TestLevel | null
  finishedAt: string | null
  /** True when this is the validation the approval is bound to. */
  matchesApproval: boolean
  errors: ComponentError[]
  testFailures: TestFailure[]
}

export type ApprovalPromotionView = {
  projectId: string
  /** The Local_Project's label, or its id when it is no longer registered. */
  projectLabel: string
  promotionId: string
  /** The Promotion_Branch name, or null when the promotion no longer exists. */
  branch: string | null
  /** The Promotion_Branch head the approval is bound to. */
  branchCommit: string
  state: PromotionState | null
  /** The included User_Stories; a story that no longer exists shows its id as the title. */
  stories: { id: string; title: string }[]
  /** The Pipeline screen of the project. */
  pipelinePath: string
}

/** What the Local_User reviews before approving (R25.3). */
export type ApprovalDetailView = Omit<ApprovalView, 'promotion'> & {
  deployment: {
    id: string
    name: string
    status: DeploymentStatus
    source: DeploymentSource
    sourceLabel: string
    targetOrgType: OrgType
  } | null
  /** The selected Changes. */
  changes: SelectedChange[]
  /** The deployment review screen, which compares each Change with the target. */
  comparisonPath: string | null
  validation: ApprovalValidationView | null
  /** True when the bound validation allows a quick deploy. */
  quickDeployEligible: boolean
  promotion: ApprovalPromotionView | null
}

export function toApprovalView(request: ApprovalRequest, deployment: Pick<Deployment, 'name'> | null): ApprovalView {
  const { binding } = request
  return {
    id: request.id,
    kind: request.kind,
    status: request.status,
    deploymentId: binding.deploymentId,
    deploymentName: deployment?.name ?? null,
    targetEnvironmentId: binding.targetEnvironmentId,
    targetLabel: binding.targetLabel,
    testLevel: binding.testLevel,
    requestedBy: request.clientIdentity
      ? { name: request.clientIdentity.name, version: request.clientIdentity.version }
      : null,
    requestedAt: request.requestedAt,
    expiresAt: request.expiresAt,
    decidedAt: request.decidedAt,
    approverChannel: request.approverChannel,
    invalidatedBy: request.invalidatedBy,
    failureReasons: [...request.failureReasons],
    promotion: binding.promotion
      ? {
          projectId: binding.promotion.projectId,
          promotionId: binding.promotion.promotionId,
          branchCommit: binding.promotion.branchCommit,
        }
      : null,
    address: approvalScreenPath(request.id),
  }
}

export type ApprovalDetailInput = {
  request: ApprovalRequest
  deployment: Deployment | null
  /** Present for a promotion approval. */
  promotion?: {
    record: Promotion | null
    projectLabel: string | null
    stories: readonly Pick<UserStory, 'id' | 'title'>[]
  }
}

export function toApprovalDetailView(input: ApprovalDetailInput): ApprovalDetailView {
  const { request, deployment } = input
  const { promotion: bound, ...base } = toApprovalView(request, deployment)
  const validation = deployment?.validation ?? null
  const matchesApproval =
    validation !== null && validation.status === 'succeeded' && validation.jobId === request.binding.validationId

  let promotion: ApprovalPromotionView | null = null
  if (bound) {
    const record = input.promotion?.record ?? null
    const titles = new Map((input.promotion?.stories ?? []).map((story) => [story.id, story.title] as const))
    promotion = {
      projectId: bound.projectId,
      projectLabel: input.promotion?.projectLabel ?? bound.projectId,
      promotionId: bound.promotionId,
      branch: record?.branch ?? null,
      branchCommit: bound.branchCommit,
      state: record?.state ?? null,
      stories: (record?.storyIds ?? []).map((id) => ({ id, title: titles.get(id) ?? id })),
      pipelinePath: `/projects/${encodeURIComponent(bound.projectId)}/pipeline`,
    }
  }

  return {
    ...base,
    deployment: deployment
      ? {
          id: deployment.id,
          name: deployment.name,
          status: deployment.status,
          source: deployment.source,
          sourceLabel: deployment.sourceLabel,
          targetOrgType: deployment.targetOrgType,
        }
      : null,
    changes: deployment ? [...deployment.changes] : [],
    comparisonPath: deployment ? `/deployments/${encodeURIComponent(deployment.id)}/review` : null,
    validation: validation
      ? {
          status: validation.status,
          jobId: validation.jobId,
          testLevel: validation.testLevel,
          finishedAt: validation.finishedAt,
          matchesApproval,
          errors: [...validation.errors],
          testFailures: [...validation.testFailures],
        }
      : null,
    quickDeployEligible: matchesApproval && validation!.quickDeployEligible,
    promotion,
  }
}
