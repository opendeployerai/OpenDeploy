/**
 * History_Repository (design key decisions 4 and 5, "Retrieve and commit",
 * "History", "Delete"; R9.1, R9.2, R9.4, R9.5, R9.6, R9.8).
 *
 * Layout under a configurable base folder (`<Data_Directory>/org-history`, or
 * `<Data_Directory>/org-history-sample` in sample mode):
 *
 *   <base>/repo                    the repository, HEAD on an empty root commit
 *   <base>/worktrees/<envId>       the History_Branch `org/<envId>` checked out
 *   <base>/tmp                     commit message files
 *
 * Each History_Branch starts from the empty root commit, so branches share no
 * files. Files are stored under `force-app/` at their retrieve-relative paths
 * (the `fileName` a retrieve with `--output-dir` reports), so the API takes and
 * returns retrieve-relative paths and maps them to `force-app/<path>` itself.
 *
 * Every Git command goes through the Git_Runner with `<base>` as the only
 * allowed root. No Remote is ever added (R9.6), and no network command runs.
 *
 * The allow-list forbids `--force` and `-D` on every command (R8.8), so:
 * - a worktree is removed with plain `git worktree remove`, and when that
 *   refuses (untracked or modified files), the contained folder is deleted and
 *   `git worktree prune` drops the registration;
 * - a branch is deleted with the safe `git branch -d`, run inside the branch's
 *   own worktree after `git switch --detach`. The detached HEAD is then the
 *   branch tip, so `-d` sees the branch as merged and deletes it.
 *
 * Repository-level changes (init, worktree add/remove, branch delete) are
 * serialised per base folder; commits on different worktrees run in parallel.
 *
 * File contents read back with `show` pass through the Git_Runner's output
 * redaction (URL userinfo, session ids). `readWorking` reads the checked-out
 * file from disk instead and returns its exact contents.
 */

import { access, copyFile, mkdir, readFile, rm, rmdir, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { isValidBranchName } from '@/lib/git/refs'
import { runGit, type GitError, type GitRunResult } from '@/lib/git/runner'
import { isSafeWorktreeSegment } from '@/lib/pipeline/worktree-paths'
import { resolveProjectPath } from '@/lib/projects/path'

/* ------------------------------------------------------------------ layout */

export const ORG_HISTORY_DIR = 'org-history'
export const ORG_HISTORY_SAMPLE_DIR = 'org-history-sample'
/** Folder inside each worktree that holds the retrieved files (R9.2). */
export const HISTORY_FILES_DIR = 'force-app'
export const HISTORY_IDENTITY = { name: 'OpenDeploy', email: 'org-history@opendeploy.local' } as const
export const ROOT_COMMIT_MESSAGE = 'OpenDeploy org history root'

/** `<dataDir>/org-history`, or `<dataDir>/org-history-sample` for sample mode. */
export function orgHistoryBaseDir(dataDir: string, mode: 'cli' | 'sample' = 'cli'): string {
  return path.join(path.resolve(dataDir), mode === 'sample' ? ORG_HISTORY_SAMPLE_DIR : ORG_HISTORY_DIR)
}

/** `org/<envId>`. Throws a HistoryRepoError for an unsafe id. */
export function historyBranchName(envId: string): string {
  checkEnvId(envId)
  return `org/${envId}`
}

/* ------------------------------------------------------------------ errors */

export type HistoryRepoErrorKind = 'invalid_env' | 'invalid_path' | 'invalid_commit' | 'not_found' | 'git_failed'

export class HistoryRepoError extends Error {
  readonly kind: HistoryRepoErrorKind
  readonly gitError: GitError | null
  constructor(kind: HistoryRepoErrorKind, message: string, gitError: GitError | null = null) {
    super(message)
    this.name = 'HistoryRepoError'
    this.kind = kind
    this.gitError = gitError
  }
}

/* -------------------------------------------------------------- validation */

function checkEnvId(envId: string): void {
  if (!isSafeWorktreeSegment(envId) || !isValidBranchName(`org/${envId}`).ok) {
    throw new HistoryRepoError('invalid_env', 'The environment id is not valid.')
  }
}

// Control characters, Windows-reserved characters, and the backslash.
const BAD_PATH_CHARS = /[\u0000-\u001f\u007f\\:*?"<>|]/

/**
 * True for a retrieve-relative path that is safe to store: forward slashes,
 * no empty, `.` or `..` segment, no leading `/`, no drive or reserved
 * characters, at most 1,000 characters.
 */
export function isSafeHistoryPath(rel: string): boolean {
  if (typeof rel !== 'string' || rel.length === 0 || rel.length > 1000) return false
  if (BAD_PATH_CHARS.test(rel)) return false
  return rel.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..')
}

function checkPath(rel: string): void {
  if (!isSafeHistoryPath(rel)) throw new HistoryRepoError('invalid_path', `The path "${String(rel)}" is not valid.`)
}

const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/

function checkCommit(commit: string): void {
  if (typeof commit !== 'string' || !SHA.test(commit)) {
    throw new HistoryRepoError('invalid_commit', 'The commit id is not valid.')
  }
}

/** The path Git sees for a retrieve-relative path. */
function gitPath(rel: string): string {
  return `${HISTORY_FILES_DIR}/${rel}`
}

/* --------------------------------------------------------------------- log */

export type HistoryCommit = {
  sha: string
  /** Committer date, strict ISO 8601 (`%cI`). */
  committedAt: string
  subject: string
  /** The message after the subject line, trimmed. */
  body: string
}

const RECORD = '\x1e'
/** One record per commit: `%H<TAB>%cI<TAB>%s`, newline, then the body. */
export const LOG_FORMAT = '--format=%x1e%H%x09%cI%x09%s%n%b'

/** Parses `git log` output written with LOG_FORMAT. Malformed records are skipped. */
export function parseHistoryLog(stdout: string): HistoryCommit[] {
  const out: HistoryCommit[] = []
  for (const record of stdout.split(RECORD)) {
    if (record.trim() === '') continue
    const newline = record.indexOf('\n')
    const head = newline === -1 ? record : record.slice(0, newline)
    const body = newline === -1 ? '' : record.slice(newline + 1)
    const [sha, committedAt, ...subject] = head.replace(/\r$/, '').split('\t')
    if (!sha || !SHA.test(sha) || !committedAt) continue
    out.push({ sha, committedAt, subject: subject.join('\t'), body: body.replace(/\r\n/g, '\n').trim() })
  }
  return out
}

/* -------------------------------------------------------------- repository */

export type HistoryWorktree = { envId: string; branch: string; dir: string }

export interface HistoryRepository {
  readonly baseDir: string
  readonly repoDir: string
  /** Creates the repository with a local identity and an empty root commit when missing (R9.1). Idempotent. */
  ensureRepo(): Promise<void>
  /** Creates `org/<envId>` from the root commit and its worktree when missing (R9.2). Idempotent. */
  ensureBranch(envId: string): Promise<HistoryWorktree>
  /** True when the History_Branch exists. */
  hasBranch(envId: string): Promise<boolean>
  /** Copies `sourceDir/<rel>` to `<worktree>/force-app/<rel>` for each path, byte for byte (R9.4). */
  copyFiles(envId: string, sourceDir: string, relPaths: readonly string[]): Promise<void>
  /** Writes text files at retrieve-relative paths (sample mode). */
  writeFiles(envId: string, files: ReadonlyMap<string, string>): Promise<void>
  /** Deletes files at retrieve-relative paths from the worktree; missing files are ignored. */
  removeFiles(envId: string, relPaths: readonly string[]): Promise<void>
  /**
   * `git add -A`, then `git commit` only when `git status --porcelain` is
   * non-empty (R9.4, R9.5). Returns the new commit's sha, or null when nothing changed.
   */
  commit(envId: string, message: string): Promise<string | null>
  /** Commits on the History_Branch, newest first, excluding the root. With paths, only commits touching them. */
  log(envId: string, options?: { paths?: readonly string[]; maxCount?: number }): Promise<HistoryCommit[]>
  /** `git show <commit>:force-app/<rel>`; null when the file is not in that commit. The commit must be on the branch. */
  show(envId: string, commit: string, rel: string): Promise<string | null>
  /** The checked-out file's exact contents, or null when it does not exist. */
  readWorking(envId: string, rel: string): Promise<string | null>
  /** Removes the worktree and deletes the History_Branch (R9.8). Tolerant of either being gone. */
  removeBranch(envId: string): Promise<void>
  /** Names of configured Remotes. Always empty for a History_Repository (R9.6). */
  remotes(): Promise<string[]>
}

export type HistoryRepositoryOptions = {
  /** `<Data_Directory>/org-history` or `<Data_Directory>/org-history-sample`; see `orgHistoryBaseDir`. */
  baseDir: string
}

/** Serialises repository-level changes per base folder, across instances. */
const repoLocks = new Map<string, Promise<unknown>>()

function withRepoLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = repoLocks.get(key) ?? Promise.resolve()
  const next = previous.then(task, task)
  const tail = next.catch(() => undefined)
  repoLocks.set(key, tail)
  void tail.then(() => {
    if (repoLocks.get(key) === tail) repoLocks.delete(key)
  })
  return next
}

async function exists(p: string): Promise<boolean> {
  return access(p).then(
    () => true,
    () => false,
  )
}

function lockKey(dir: string): string {
  return process.platform === 'win32' ? dir.toLowerCase() : dir
}

export function createHistoryRepository(options: HistoryRepositoryOptions): HistoryRepository {
  const baseDir = path.resolve(options.baseDir)
  const repoDir = path.join(baseDir, 'repo')
  const worktreesDir = path.join(baseDir, 'worktrees')
  const tmpDir = path.join(baseDir, 'tmp')
  const key = lockKey(baseDir)

  function git(cwd: string, args: string[]): Promise<GitRunResult> {
    return runGit({ args, cwd, class: 'local' }, { allowedRoots: [baseDir] })
  }

  async function gitOrThrow(cwd: string, args: string[], what: string): Promise<string> {
    const res = await git(cwd, args)
    if (!res.ok) throw new HistoryRepoError('git_failed', `${what}: ${res.error.message}`, res.error)
    return res.stdout
  }

  function worktreeDir(envId: string): string {
    checkEnvId(envId)
    return path.join(worktreesDir, envId)
  }

  /** Resolves `<worktree>/force-app/<rel>` and checks containment by real path. */
  async function filePath(envId: string, rel: string): Promise<string> {
    checkPath(rel)
    const filesDir = path.join(worktreeDir(envId), HISTORY_FILES_DIR)
    try {
      return await resolveProjectPath(filesDir, rel)
    } catch {
      throw new HistoryRepoError('invalid_path', `The path "${rel}" is outside the history folder.`)
    }
  }

  async function deleteContained(container: string, target: string): Promise<void> {
    const resolved = await resolveProjectPath(container, target)
    if (path.relative(path.resolve(container), resolved) === '') {
      throw new Error('Refusing to delete the worktrees folder itself.')
    }
    await rm(resolved, { recursive: true, force: true, maxRetries: 3 })
  }

  async function rootCommit(): Promise<string> {
    return (await gitOrThrow(repoDir, ['rev-parse', 'HEAD'], 'The history root commit could not be read')).trim()
  }

  async function branchExists(branch: string): Promise<boolean> {
    if (!(await exists(path.join(repoDir, '.git')))) return false
    const res = await git(repoDir, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])
    return res.ok && res.stdout.trim() !== ''
  }

  /** The branch checked out in `dir`, or null when `dir` is not a working worktree. */
  async function checkedOutBranch(dir: string): Promise<string | null> {
    if (!(await exists(path.join(dir, '.git')))) return null
    const res = await git(dir, ['rev-parse', '--abbrev-ref', 'HEAD'])
    return res.ok ? res.stdout.trim() : null
  }

  async function ensureRepoUnlocked(): Promise<void> {
    await mkdir(repoDir, { recursive: true })
    if (await exists(path.join(repoDir, '.git'))) {
      const head = await git(repoDir, ['rev-parse', '--verify', '--quiet', 'HEAD'])
      if (head.ok && head.stdout.trim() !== '') return
    } else {
      await gitOrThrow(repoDir, ['init', '-b', 'main'], 'The history repository could not be created')
    }
    // Local settings only: OpenDeployer's own identity, files stored byte for byte,
    // no signing prompts, and no hooks from the Local_User's global config.
    const settings: Array<[string, string]> = [
      ['user.name', HISTORY_IDENTITY.name],
      ['user.email', HISTORY_IDENTITY.email],
      ['commit.gpgsign', 'false'],
      ['core.autocrlf', 'false'],
      ['core.safecrlf', 'false'],
      ['core.longpaths', 'true'],
      ['core.hooksPath', path.join(repoDir, '.git', 'opendeploy-no-hooks')],
    ]
    for (const [name, value] of settings) {
      await gitOrThrow(repoDir, ['config', '--local', name, value], 'The history repository could not be configured')
    }
    await gitOrThrow(
      repoDir,
      ['commit', '--allow-empty', '--no-verify', '-m', ROOT_COMMIT_MESSAGE],
      'The history root commit could not be created',
    )
  }

  async function ensureRepo(): Promise<void> {
    await withRepoLock(key, ensureRepoUnlocked)
  }

  async function ensureBranch(envId: string): Promise<HistoryWorktree> {
    const dir = worktreeDir(envId)
    const branch = historyBranchName(envId)
    return withRepoLock(key, async () => {
      await ensureRepoUnlocked()
      if ((await checkedOutBranch(dir)) === branch) return { envId, branch, dir }

      if (await exists(dir)) await deleteContained(worktreesDir, dir)
      await mkdir(worktreesDir, { recursive: true })
      await git(repoDir, ['worktree', 'prune'])
      const args = (await branchExists(branch))
        ? ['worktree', 'add', '--', dir, branch]
        : ['worktree', 'add', '-b', branch, '--', dir, await rootCommit()]
      await gitOrThrow(repoDir, args, 'The history worktree could not be created')
      return { envId, branch, dir }
    })
  }

  async function hasBranch(envId: string): Promise<boolean> {
    return branchExists(historyBranchName(envId))
  }

  async function copyFiles(envId: string, sourceDir: string, relPaths: readonly string[]): Promise<void> {
    for (const rel of relPaths) checkPath(rel)
    for (const rel of relPaths) {
      let source: string
      try {
        source = await resolveProjectPath(sourceDir, rel)
      } catch {
        throw new HistoryRepoError('invalid_path', `The path "${rel}" is outside the retrieve folder.`)
      }
      const target = await filePath(envId, rel)
      await mkdir(path.dirname(target), { recursive: true })
      await copyFile(source, target)
    }
  }

  async function writeFiles(envId: string, files: ReadonlyMap<string, string>): Promise<void> {
    for (const rel of files.keys()) checkPath(rel)
    for (const [rel, content] of files) {
      const target = await filePath(envId, rel)
      await mkdir(path.dirname(target), { recursive: true })
      await writeFile(target, content, 'utf8')
    }
  }

  async function removeFiles(envId: string, relPaths: readonly string[]): Promise<void> {
    for (const rel of relPaths) checkPath(rel)
    const filesDir = path.join(worktreeDir(envId), HISTORY_FILES_DIR)
    for (const rel of relPaths) {
      const target = await filePath(envId, rel)
      await rm(target, { force: true })
      // Drop folders left empty, up to (not including) force-app.
      let parent = path.dirname(target)
      while (path.relative(filesDir, parent) !== '' && !path.relative(filesDir, parent).startsWith('..')) {
        const removed = await rmdir(parent).then(
          () => true,
          () => false,
        )
        if (!removed) break
        parent = path.dirname(parent)
      }
    }
  }

  async function commit(envId: string, message: string): Promise<string | null> {
    const dir = worktreeDir(envId)
    const branch = historyBranchName(envId)
    if (typeof message !== 'string' || message.trim() === '' || message.includes('\0')) {
      throw new HistoryRepoError('git_failed', 'A commit message is required.')
    }
    if ((await checkedOutBranch(dir)) !== branch) {
      throw new HistoryRepoError('not_found', `The history worktree for ${envId} is missing.`)
    }
    await gitOrThrow(dir, ['add', '-A'], 'The history files could not be staged')
    const status = await gitOrThrow(dir, ['status', '--porcelain', '--untracked-files=all'], 'The history status could not be read')
    if (status.trim() === '') return null

    // The message goes through a file so no line of it is read as an argument.
    await mkdir(tmpDir, { recursive: true })
    const messageFile = path.join(tmpDir, `commit-${envId}-${randomUUID()}.txt`)
    await writeFile(messageFile, message, 'utf8')
    try {
      await gitOrThrow(dir, ['commit', '--no-verify', '-F', messageFile], 'The history commit failed')
    } finally {
      await rm(messageFile, { force: true })
    }
    return (await gitOrThrow(dir, ['rev-parse', 'HEAD'], 'The history commit could not be read')).trim()
  }

  async function log(envId: string, opts: { paths?: readonly string[]; maxCount?: number } = {}): Promise<HistoryCommit[]> {
    const branch = historyBranchName(envId)
    const paths = opts.paths ?? []
    for (const rel of paths) checkPath(rel)
    if (!(await branchExists(branch))) return []
    const args = ['log', '--min-parents=1', LOG_FORMAT]
    if (opts.maxCount !== undefined) {
      if (!Number.isInteger(opts.maxCount) || opts.maxCount < 1) {
        throw new HistoryRepoError('git_failed', 'maxCount must be a positive integer.')
      }
      args.push(`--max-count=${opts.maxCount}`)
    }
    args.push(`refs/heads/${branch}`, '--', ...paths.map(gitPath))
    return parseHistoryLog(await gitOrThrow(repoDir, args, 'The history log could not be read'))
  }

  async function show(envId: string, commitSha: string, rel: string): Promise<string | null> {
    const branch = historyBranchName(envId)
    checkCommit(commitSha)
    checkPath(rel)
    if (!(await branchExists(branch))) return null
    // Only commits on this Environment's branch may be read.
    const onBranch = await git(repoDir, ['merge-base', '--is-ancestor', commitSha, `refs/heads/${branch}`])
    if (!onBranch.ok) return null
    const res = await git(repoDir, ['show', `${commitSha}:${gitPath(rel)}`])
    if (res.ok) return res.stdout
    if (/does not exist|exists on disk, but not in|bad object|invalid object/i.test(res.error.message)) return null
    throw new HistoryRepoError('git_failed', `The history file could not be read: ${res.error.message}`, res.error)
  }

  async function readWorking(envId: string, rel: string): Promise<string | null> {
    const target = await filePath(envId, rel)
    return readFile(target, 'utf8').catch(() => null)
  }

  async function removeBranch(envId: string): Promise<void> {
    const dir = worktreeDir(envId)
    const branch = historyBranchName(envId)
    await withRepoLock(key, async () => {
      if (!(await exists(path.join(repoDir, '.git')))) {
        if (await exists(dir)) await deleteContained(worktreesDir, dir)
        return
      }
      if (await branchExists(branch)) {
        // `branch -d` needs a HEAD that contains the branch, so it runs in a
        // worktree detached at the branch tip.
        if ((await checkedOutBranch(dir)) === branch) {
          await gitOrThrow(dir, ['switch', '--detach'], 'The history worktree could not be detached')
        } else {
          // Missing, broken, or detached elsewhere (a crashed delete): open it again at the tip.
          if (await exists(dir)) await deleteContained(worktreesDir, dir)
          await git(repoDir, ['worktree', 'prune'])
          await mkdir(worktreesDir, { recursive: true })
          await gitOrThrow(repoDir, ['worktree', 'add', '--detach', '--', dir, branch], 'The history worktree could not be opened')
        }
        await gitOrThrow(dir, ['branch', '-d', branch], 'The history branch could not be deleted')
      }
      if (await exists(dir)) {
        const removed = await git(repoDir, ['worktree', 'remove', '--', dir])
        if (!removed.ok || (await exists(dir))) await deleteContained(worktreesDir, dir)
      }
      await git(repoDir, ['worktree', 'prune'])
    })
  }

  async function remotes(): Promise<string[]> {
    if (!(await exists(path.join(repoDir, '.git')))) return []
    const out = await gitOrThrow(repoDir, ['remote'], 'The history remotes could not be listed')
    return out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
  }

  return {
    baseDir,
    repoDir,
    ensureRepo,
    ensureBranch,
    hasBranch,
    copyFiles,
    writeFiles,
    removeFiles,
    commit,
    log,
    show,
    readWorking,
    removeBranch,
    remotes,
  }
}
