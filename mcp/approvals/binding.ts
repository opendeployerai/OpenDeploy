// Approval_Binding: the live values an Approval_Request is bound to (R7.3).
//
// `captureBinding` reads those values from live state, and `bindingHash` turns
// a binding into the value stored with the request. Two bindings are equal when
// their hashes are equal (R7.6). The service compares a fresh capture with the
// stored hash on every read and inside `approve` (decision 8, R7.8, R7.12).

import { createHash } from 'node:crypto'
import type { CurrentHashResult } from '../../lib/deployments/service'
import type { Promotion } from '../../lib/pipeline/types'
import type { Deployment, TestLevel } from '../../lib/storage/types'

export type ApprovalBinding = {
  deploymentId: string
  /** Deployment.selectionHash (project sources: file-content hash). */
  selectionHash: string
  /** Deployment.validation.jobId of the successful Check_Only_Validation. */
  validationId: string
  targetEnvironmentId: string
  /** What the Local_User must type. */
  targetLabel: string
  /** RunLocalTests or stronger for production. */
  testLevel: TestLevel
  /** Promotions only: `branchCommit` is the head of the Promotion_Branch. */
  promotion?: { projectId: string; promotionId: string; branchCommit: string }
}

/** The first bound value found changed when a pending request was invalidated. */
export type ApprovalInvalidation =
  | 'selection'
  | 'validation'
  | 'target'
  | 'test_level'
  | 'branch_commit'
  | 'deployment_gone'

// --- Binding hash ------------------------------------------------------------

/**
 * The canonical JSON of a binding: an array of its values in a fixed key
 * order, so the text never depends on the order the object's keys were set.
 * A deployment binding has `null` in the promotion slot.
 */
export function canonicalBindingJson(binding: ApprovalBinding): string {
  const promotion = binding.promotion
    ? [binding.promotion.projectId, binding.promotion.promotionId, binding.promotion.branchCommit]
    : null
  return JSON.stringify([
    binding.deploymentId,
    binding.selectionHash,
    binding.validationId,
    binding.targetEnvironmentId,
    binding.targetLabel,
    binding.testLevel,
    promotion,
  ])
}

/** sha256 (lowercase hex) of the canonical JSON of `binding`. */
export function bindingHash(binding: ApprovalBinding): string {
  return createHash('sha256').update(canonicalBindingJson(binding)).digest('hex')
}

// --- Capture ---------------------------------------------------------------

/** Names the promotion whose Promotion_Branch head is bound. */
export type PromotionRef = { projectId: string; promotionId: string }

/** The live values that exist even when no current successful validation does. */
export type LiveBindingValues = Pick<ApprovalBinding, 'deploymentId' | 'selectionHash' | 'targetEnvironmentId' | 'targetLabel'> & {
  promotion?: { projectId: string; promotionId: string; branchCommit: string }
}

export type CaptureBindingResult =
  | { ok: true; binding: ApprovalBinding }
  /**
   * The deployment has no successful Check_Only_Validation of its current
   * Selection_Hash (R7.1, R7.2). `live` carries the values that could be read,
   * so a caller can tell a selection change from a validation change.
   */
  | { ok: false; reason: 'validation_required'; live: LiveBindingValues }
  /** The deployment, or the named promotion, does not exist (or the promotion belongs to another deployment). */
  | { ok: false; reason: 'not_found'; what: 'deployment' | 'promotion' }
  /** The deployment's Local_Project could not be read, so the current hash is unknown. */
  | { ok: false; reason: 'project_unavailable' }
  /** The Promotion_Branch head could not be read in the promotion's worktree. */
  | { ok: false; reason: 'branch_unavailable' }

export type BindingCaptureDeps = {
  /** Reads a deployment record. */
  getDeployment: (id: string) => Promise<Deployment | null>
  /**
   * The deployment service's `currentSelectionHash`: project and promotion
   * sources hash the selected files on disk, so on-disk edits count (R6.4).
   */
  currentSelectionHash: (id: string) => Promise<CurrentHashResult>
  /** Reads a promotion record. */
  getPromotion: (projectId: string, promotionId: string) => Promise<Promotion | null>
  /**
   * `git rev-parse` of `branch` through the Git_Runner in the promotion's
   * worktree. Returns the commit id, or null when it cannot be read.
   */
  readPromotionHead: (promotion: Promotion) => Promise<string | null>
}

export type BindingCapture = {
  /**
   * Reads the live Approval_Binding of a deployment, and for a promotion the
   * head of its Promotion_Branch (R7.3, R7.8, R7.12).
   */
  captureBinding(deploymentId: string, promotion?: PromotionRef): Promise<CaptureBindingResult>
}

export function createBindingCapture(deps: BindingCaptureDeps): BindingCapture {
  async function captureBinding(deploymentId: string, ref?: PromotionRef): Promise<CaptureBindingResult> {
    const deployment = await deps.getDeployment(deploymentId)
    if (!deployment) return { ok: false, reason: 'not_found', what: 'deployment' }

    const current = await deps.currentSelectionHash(deploymentId)
    if (!current.ok) {
      return current.reason === 'not_found'
        ? { ok: false, reason: 'not_found', what: 'deployment' }
        : { ok: false, reason: 'project_unavailable' }
    }

    let promotion: LiveBindingValues['promotion']
    if (ref) {
      const record = await deps.getPromotion(ref.projectId, ref.promotionId)
      if (!record || record.deploymentId !== deploymentId) return { ok: false, reason: 'not_found', what: 'promotion' }
      const head = await deps.readPromotionHead(record)
      if (!head) return { ok: false, reason: 'branch_unavailable' }
      promotion = { projectId: record.projectId, promotionId: record.id, branchCommit: head }
    }

    const live: LiveBindingValues = {
      deploymentId: deployment.id,
      selectionHash: current.hash,
      targetEnvironmentId: deployment.targetEnvId,
      // The label `deploymentService.start` requires the Local_User to type.
      targetLabel: deployment.targetLabel,
      ...(promotion ? { promotion } : {}),
    }

    const validation = deployment.validation
    const validated =
      validation.status === 'succeeded' &&
      validation.jobId !== null &&
      validation.testLevel !== null &&
      validation.selectionHash === current.hash
    if (!validated) return { ok: false, reason: 'validation_required', live }

    const binding: ApprovalBinding = {
      deploymentId: live.deploymentId,
      selectionHash: live.selectionHash,
      validationId: validation.jobId as string,
      targetEnvironmentId: live.targetEnvironmentId,
      targetLabel: live.targetLabel,
      testLevel: validation.testLevel as TestLevel,
      ...(promotion ? { promotion } : {}),
    }
    return { ok: true, binding }
  }

  return { captureBinding }
}

// --- Process-wide defaults -----------------------------------------------------

/** `git rev-parse --verify --quiet refs/heads/<branch>^{commit}` in the promotion's worktree. */
async function defaultReadPromotionHead(promotion: Promotion): Promise<string | null> {
  const [{ getConfig }, { runGit }, { isValidBranchName }, { promotionWorktreeDir }] = await Promise.all([
    import('../../lib/config'),
    import('../../lib/git/runner'),
    import('../../lib/git/refs'),
    import('../../lib/pipeline/worktree-paths'),
  ])
  if (!isValidBranchName(promotion.branch).ok) return null
  let cwd: string
  try {
    cwd = promotionWorktreeDir(getConfig().dataDir, promotion.projectId, promotion.id)
  } catch {
    return null
  }
  const res = await runGit({
    args: ['rev-parse', '--verify', '--quiet', `refs/heads/${promotion.branch}^{commit}`],
    cwd,
    class: 'local',
  })
  if (!res.ok) return null
  const sha = res.stdout.trim()
  return /^[0-9a-f]{40,64}$/.test(sha) ? sha : null
}

/** The capture for the running app: process-wide storage, deployment service, and Git_Runner. */
export function defaultBindingCaptureDeps(): BindingCaptureDeps {
  return {
    getDeployment: async (id) => (await import('../../lib/storage')).getStorage().deployments.get(id),
    currentSelectionHash: async (id) =>
      (await import('../../lib/deployments/service')).getDeploymentService().currentSelectionHash(id),
    getPromotion: async (projectId, promotionId) =>
      (await import('../../lib/storage')).getStorage().promotions.get(projectId, promotionId),
    readPromotionHead: defaultReadPromotionHead,
  }
}
