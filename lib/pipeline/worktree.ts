/**
 * Promotion_Worktree manager (design "Where promotion work runs", R8.2, R14.12).
 *
 * Every promotion step runs in a linked worktree at
 * `<dataDir>/worktrees/<projectId>/<promotionId>`, checked out at the
 * Promotion_Branch, so the Local_User's own checkout and current branch are
 * never touched (R14.12). All Git work goes through the Git_Runner; its default
 * roots include each project's `<dataDir>/worktrees/<projectId>/` folder
 * (amended R8.2, see `gitRootsFor` in lib/git/runner.ts).
 *
 * Removal and the allow-list. The design names `git worktree remove --force`,
 * but `--force` is forbidden on every Git command (R8.8). `remove` therefore
 * runs plain `git worktree remove <dir>`, which refuses a worktree with
 * modified or untracked files. When it fails, the folder is deleted directly
 * (only after checking it lies inside `<dataDir>/worktrees/<projectId>/`) and
 * `git worktree prune` drops the now-dangling registration. Nothing in the
 * Local_User's checkout is affected either way: a Promotion_Worktree holds only
 * OpenDeployer's own merge state, and every commit it made is already on the
 * Promotion_Branch in the shared object store.
 */

import { access, mkdir, readdir, realpath, rm, rmdir } from 'node:fs/promises'
import path from 'node:path'
import { getConfig } from '@/lib/config'
import { isValidBranchName } from '@/lib/git/refs'
import { runGit, type GitError, type GitRunResult } from '@/lib/git/runner'
import { resolveProjectPath } from '@/lib/projects/path'
import type { LocalProject } from '@/lib/projects/types'
import { getStorage } from '@/lib/storage'
import type { Storage } from '@/lib/storage/types'
import type { PromotionState } from './types'
import {
  isSafeWorktreeSegment,
  projectWorktreesDir,
  promotionWorktreeDir,
  worktreesRoot,
} from './worktree-paths'

export { projectWorktreesDir, promotionWorktreeDir, worktreesRoot } from './worktree-paths'

export type Worktree = { projectId: string; promotionId: string; dir: string; branch: string }

export type WorktreeErrorKind =
  | 'invalid_id' // a project or promotion id that is not a safe folder name
  | 'invalid_branch' // not a valid branch name (R8.3)
  | 'project_unknown'
  | 'already_exists' // `add` found the worktree folder already present
  | 'git_failed'

export class WorktreeError extends Error {
  readonly kind: WorktreeErrorKind
  readonly gitError: GitError | null
  constructor(kind: WorktreeErrorKind, message: string, gitError: GitError | null = null) {
    super(message)
    this.name = 'WorktreeError'
    this.kind = kind
    this.gitError = gitError
  }
}

export interface WorktreeManager {
  /** `git worktree add <dir> <branch>`; `<dir>` is <dataDir>/worktrees/<projectId>/<promotionId>. The branch must exist. */
  add(projectId: string, promotionId: string, branch: string): Promise<Worktree>
  /**
   * For a retry: returns the existing worktree when it is registered, checked
   * out at `branch`, and clean; otherwise removes whatever is there and adds it
   * again at the branch tip.
   */
  reuse(projectId: string, promotionId: string, branch: string): Promise<Worktree>
  /**
   * `git worktree remove <dir>` (no `--force`, R8.8); when that fails, deletes the
   * contained folder and runs `git worktree prune`. Tolerant of an already-gone folder.
   */
  remove(projectId: string, promotionId: string): Promise<void>
  /**
   * `git worktree prune` for every Version_Control project, then removes every
   * `<dataDir>/worktrees/<projectId>/<promotionId>` folder whose promotion is
   * missing or final, and every folder of a project that is no longer registered.
   * Never throws.
   */
  pruneAtStartup(): Promise<void>
}

/**
 * Promotion states after which the worktree is no longer needed. Every other
 * state, including `conflict` and `blocked_merge`, keeps it for a retry.
 */
export const WORKTREE_FINAL_STATES: readonly PromotionState[] = ['completed', 'failed', 'canceled']

export type WorktreeDeps = {
  storage?: () => Pick<Storage, 'projects' | 'promotions'>
  /** Data_Directory holding the `worktrees` folder. Defaults to `config.dataDir`. */
  dataDir?: () => string
  /** Receives non-fatal problems during `pruneAtStartup`. */
  warn?: (message: string, error?: unknown) => void
}

/* ----------------------------------------------------------------- helpers */

async function exists(p: string): Promise<boolean> {
  return access(p).then(
    () => true,
    () => false,
  )
}

/** A comparable form of a path: realpath'd when it exists, case-folded on Windows. */
async function comparable(p: string): Promise<string> {
  const resolved = await realpath(p).catch(() => path.resolve(p))
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function git(cwd: string, args: string[]): Promise<GitRunResult> {
  return runGit({ args, cwd, class: 'local' })
}

type ListedWorktree = { dir: string; branch: string | null }

/** Parses `git worktree list --porcelain`. */
export function parseWorktreeList(stdout: string): ListedWorktree[] {
  const out: ListedWorktree[] = []
  let current: ListedWorktree | null = null
  for (const line of stdout.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      current = { dir: line.slice('worktree '.length), branch: null }
      out.push(current)
    } else if (current && line.startsWith('branch ')) {
      const ref = line.slice('branch '.length)
      current.branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref
    }
  }
  return out
}

function checkIds(projectId: string, promotionId: string): void {
  if (!isSafeWorktreeSegment(projectId) || !isSafeWorktreeSegment(promotionId)) {
    throw new WorktreeError('invalid_id', 'The project or promotion id is not valid.')
  }
}

function checkBranch(branch: string): void {
  const check = isValidBranchName(branch)
  if (!check.ok) throw new WorktreeError('invalid_branch', check.reason)
}

/* ----------------------------------------------------------------- manager */

export function createWorktreeManager(deps: WorktreeDeps = {}): WorktreeManager {
  const storage = deps.storage ?? getStorage
  const dataDir = deps.dataDir ?? (() => getConfig().dataDir)
  const warn = deps.warn ?? (() => undefined)

  async function projectOrThrow(projectId: string): Promise<LocalProject> {
    const project = await storage().projects.get(projectId)
    if (!project) throw new WorktreeError('project_unknown', 'The project is not registered.')
    return project
  }

  /**
   * Deletes `target` only when it lies strictly inside `container` (lexically and
   * by real path), so a crafted id or a link cannot point the delete elsewhere.
   */
  async function deleteContained(container: string, target: string): Promise<void> {
    const resolved = await resolveProjectPath(container, target)
    if (path.relative(path.resolve(container), resolved) === '') {
      throw new Error('Refusing to delete the worktrees folder itself.')
    }
    await rm(resolved, { recursive: true, force: true, maxRetries: 3 })
  }

  async function add(projectId: string, promotionId: string, branch: string): Promise<Worktree> {
    checkIds(projectId, promotionId)
    checkBranch(branch)
    const project = await projectOrThrow(projectId)
    const dir = promotionWorktreeDir(dataDir(), projectId, promotionId)
    if (await exists(dir)) {
      throw new WorktreeError('already_exists', `A worktree folder already exists for promotion ${promotionId}.`)
    }
    await mkdir(projectWorktreesDir(dataDir(), projectId), { recursive: true })
    // Drop registrations whose folders are gone, so a branch left "checked out"
    // by a crashed run's deleted worktree can be checked out again.
    await git(project.root, ['worktree', 'prune'])
    const res = await git(project.root, ['worktree', 'add', '--', dir, branch])
    if (!res.ok) {
      throw new WorktreeError('git_failed', `The promotion worktree could not be created: ${res.error.message}`, res.error)
    }
    return { projectId, promotionId, dir, branch }
  }

  async function remove(projectId: string, promotionId: string): Promise<void> {
    checkIds(projectId, promotionId)
    const container = projectWorktreesDir(dataDir(), projectId)
    const dir = promotionWorktreeDir(dataDir(), projectId, promotionId)
    const project = await storage().projects.get(projectId)

    if (await exists(dir)) {
      const removed = project ? await git(project.root, ['worktree', 'remove', '--', dir]) : null
      // Plain remove refuses a dirty worktree and `--force` is not allowed (R8.8),
      // so delete the contained folder instead; prune below drops its registration.
      if (!removed?.ok || (await exists(dir))) await deleteContained(container, dir)
    }
    if (project) await git(project.root, ['worktree', 'prune'])
  }

  async function reuse(projectId: string, promotionId: string, branch: string): Promise<Worktree> {
    checkIds(projectId, promotionId)
    checkBranch(branch)
    const project = await projectOrThrow(projectId)
    const dir = promotionWorktreeDir(dataDir(), projectId, promotionId)

    if (await exists(dir)) {
      const listed = await git(project.root, ['worktree', 'list', '--porcelain'])
      if (listed.ok) {
        const want = await comparable(dir)
        const entries = parseWorktreeList(listed.stdout)
        let match: ListedWorktree | undefined
        for (const entry of entries) {
          if ((await comparable(entry.dir)) === want) match = entry
        }
        if (match?.branch === branch) {
          const status = await git(dir, ['status', '--porcelain', '--untracked-files=all'])
          if (status.ok && status.stdout.trim() === '') return { projectId, promotionId, dir, branch }
        }
      }
      await remove(projectId, promotionId)
    }
    return add(projectId, promotionId, branch)
  }

  async function pruneAtStartup(): Promise<void> {
    let projects: LocalProject[]
    try {
      const [cli, sample] = await Promise.all([
        storage().projects.list({ mode: 'cli' }),
        storage().projects.list({ mode: 'sample' }),
      ])
      projects = [...cli, ...sample]
    } catch (error) {
      warn('Could not list projects to prune promotion worktrees.', error)
      return
    }

    for (const project of projects) {
      if (!project.versionControl) continue
      const res = await git(project.root, ['worktree', 'prune'])
      if (!res.ok) warn(`Could not prune worktrees for project ${project.label}: ${res.error.message}`)
    }

    const root = worktreesRoot(dataDir())
    const projectDirs = await readdir(root, { withFileTypes: true }).catch(() => [])
    const byId = new Map(projects.map((project) => [project.id, project]))

    for (const entry of projectDirs) {
      if (!entry.isDirectory() || !isSafeWorktreeSegment(entry.name)) continue
      const project = byId.get(entry.name)
      const container = path.join(root, entry.name)
      try {
        if (!project) {
          // The project is no longer registered; its repository cannot be pruned, only the folder removed.
          await deleteContained(root, container)
          continue
        }
        const promotions = await storage().promotions.list(project.id)
        const live = new Set(
          promotions.filter((promotion) => !WORKTREE_FINAL_STATES.includes(promotion.state)).map((p) => p.id),
        )
        const promotionDirs = await readdir(container, { withFileTypes: true }).catch(() => [])
        for (const sub of promotionDirs) {
          if (!sub.isDirectory() || !isSafeWorktreeSegment(sub.name) || live.has(sub.name)) continue
          await remove(project.id, sub.name).catch((error) =>
            warn(`Could not remove the orphaned worktree ${sub.name}.`, error),
          )
        }
        await rmdir(container).catch(() => undefined) // only succeeds when empty
      } catch (error) {
        warn(`Could not clean the worktrees folder ${entry.name}.`, error)
      }
    }
  }

  return { add, reuse, remove, pruneAtStartup }
}

let defaultManager: WorktreeManager | null = null

/** The manager for the running app, using the configured storage and Data_Directory. */
export function getWorktreeManager(): WorktreeManager {
  defaultManager ??= createWorktreeManager()
  return defaultManager
}
