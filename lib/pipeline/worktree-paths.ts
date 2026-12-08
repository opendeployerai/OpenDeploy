/**
 * Promotion_Worktree paths (design "Where promotion work runs", amended R8.2).
 * Pure path helpers shared by the Git_Runner's containment check and the
 * worktree manager, kept apart so `lib/git/runner.ts` need not import the
 * manager (which imports the runner).
 */

import path from 'node:path'

/** Name of the folder under the Data_Directory that holds every Promotion_Worktree. */
export const WORKTREES_DIR_NAME = 'worktrees'

/** Ids used as folder names: letters, digits, `_` and `-` only, so they cannot climb out of their parent. */
const SAFE_SEGMENT = /^[A-Za-z0-9_-]{1,100}$/

/** True when `id` may be used as one folder-name segment. */
export function isSafeWorktreeSegment(id: string): boolean {
  return typeof id === 'string' && SAFE_SEGMENT.test(id)
}

/** `<dataDir>/worktrees`. */
export function worktreesRoot(dataDir: string): string {
  return path.join(path.resolve(dataDir), WORKTREES_DIR_NAME)
}

/** `<dataDir>/worktrees/<projectId>`: the only folder outside a Project_Root a Git command may run in (R8.2). */
export function projectWorktreesDir(dataDir: string, projectId: string): string {
  if (!isSafeWorktreeSegment(projectId)) throw new Error('The project id is not a valid folder name.')
  return path.join(worktreesRoot(dataDir), projectId)
}

/** `<dataDir>/worktrees/<projectId>/<promotionId>`. */
export function promotionWorktreeDir(dataDir: string, projectId: string, promotionId: string): string {
  if (!isSafeWorktreeSegment(promotionId)) throw new Error('The promotion id is not a valid folder name.')
  return path.join(projectWorktreesDir(dataDir, projectId), promotionId)
}
