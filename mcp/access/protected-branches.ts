// Protected-branch classifier (R9.5, R9.6).
//
// An Agent may not commit to, push, merge into, or switch to and change an
// Environment_Branch outside a Promotion (R9.5). The Environment_Branches are
// the `envBranch` names of the project's Pipeline_Stages; the Main_Branch is
// one of them because the last stage uses it (R13.2). A project without a
// Pipeline, or with a Pipeline that has no stages, has no Environment_Branches,
// so nothing is guarded.
//
// Promotions are not agent actions on an Environment_Branch: PromotionRunner
// merges and pushes it itself inside its own Project_Lock, and the promotion
// tools only call the runner. The Git_Runner's refusal of history-rewriting
// and work-discarding commands stays in force underneath this guard (R9.6).

import { getStorage, type Storage } from '@/lib/storage'

export type BranchClass = 'environment-branch' | 'promotion-branch' | 'feature-branch' | 'other'

/** Prefix of every Feature_Branch, as `featureBranchName` in lib/git/refs builds it (R19.3). */
const FEATURE_PREFIX = 'feature/'
/** Prefix of every Promotion_Branch, as `promotionBranchName` in lib/git/refs builds it (R14.2). */
const PROMOTION_PREFIX = 'promotion/'

export type ClassifyBranchDeps = {
  storage?: () => Storage
}

/**
 * Classifies `branch` for the project `projectId`. Environment_Branch names
 * come from the project's pipeline stages and match exactly, as Git branch
 * names do; the Main_Branch counts as one when a stage uses it. Pipeline setup
 * rejects stage branches with a reserved prefix (R13.4), so the classes do not
 * overlap.
 */
export async function classifyBranch(
  projectId: string,
  branch: string,
  deps: ClassifyBranchDeps = {},
): Promise<BranchClass> {
  const storage = deps.storage ?? getStorage
  const pipeline = await storage().pipelines.get(projectId)
  if (pipeline?.stages.some((stage) => stage.envBranch === branch)) return 'environment-branch'
  if (branch.startsWith(PROMOTION_PREFIX) && branch.length > PROMOTION_PREFIX.length) return 'promotion-branch'
  if (branch.startsWith(FEATURE_PREFIX) && branch.length > FEATURE_PREFIX.length) return 'feature-branch'
  return 'other'
}

/**
 * Git tools whose target branch goes through `classifyBranch`; each refuses
 * with `protected_branch` when the branch it would change is an
 * Environment_Branch (R9.5). `create_branch` is listed because it can switch to
 * the new branch; the tool applies the guard only when the result would change
 * an Environment_Branch.
 */
export const BRANCH_GUARDED_TOOLS: ReadonlySet<string> = new Set([
  'commit_files',
  'push_branch',
  'pull_branch',
  'switch_branch',
  'create_branch',
])
