/**
 * Repository operations (design "Repository operations", R9, R10, R11).
 *
 * The typed surface the Git panel and the pipeline engine call. Every function
 * builds a GitCommand and runs it through `runGit`, so each call is
 * allow-list-checked, cwd-contained, redacted, and timed. Like the runner, these
 * functions never throw: each returns a `RepoResult`, whose error is either a
 * runner `GitError` (with a user-facing explanation added for auth, divergence,
 * and dirty-tree failures) or a validation error raised before Git is spawned.
 *
 * Argument hygiene. The allow-list scans every argument, so user-supplied text
 * is never passed as a bare argument that could look like a flag or a forbidden
 * subcommand:
 * - file paths are contained with `resolveProjectPath`, made relative to the
 *   Project_Root, and passed as `:(literal)<path>` pathspecs after `--`, so a
 *   file named `-f` or `reset`, or one containing glob characters, means exactly
 *   that file (R10.1);
 * - the commit message is passed as `--message=<text>` (R10.2);
 * - branch and remote names pass `isValidBranchName` / `isValidRemoteName`
 *   (R8.3, R8.4), so none begins with `-`.
 */

import path from 'node:path'
import { resolveProjectPath } from '@/lib/projects/path'
import { isValidBranchName, isValidRemoteName } from './refs'
import { runGit, type GitCommandClass, type GitErrorKind, type GitRunResult } from './runner'
import { isUnmerged, parseStatusV2, type WorkingTreeStatus } from './status'

export type { FileStatus, StatusCode, WorkingTreeStatus } from './status'

/* ------------------------------------------------------------------ types */

export type RepoErrorKind =
  | GitErrorKind
  | 'invalid_path' // a path outside the Project_Root, or no paths given (R10.1)
  | 'invalid_branch' // fails isValidBranchName (R8.3)
  | 'invalid_remote' // fails isValidRemoteName (R8.4)
  | 'invalid_ref' // a diff ref that could be read as a flag
  | 'empty_message' // commit without a message (R10.3)
  | 'nothing_staged' // commit with no staged changes (R10.4)
  | 'no_remote' // no Remote configured, or the named one is missing (R11.6)
  | 'no_upstream' // the current branch has no configured upstream (R11.2, R11.3)
  | 'no_commits' // the operation needs a commit and the branch is unborn (R9.5)
  | 'detached_head' // the operation needs a current branch

export type RepoError = {
  kind: RepoErrorKind
  /** Redacted, user-facing. */
  message: string
  /** Conflicting files (paths relative to the Project_Root) on a `conflict` error (R11.5). */
  files?: string[]
}

export type RepoResult<T> = { ok: true; value: T } | { ok: false; error: RepoError }

export type BranchInfo = { name: string; current: boolean; upstream: string | null }

export type RemoteInfo = { name: string; fetchUrl: string | null; pushUrl: string | null }

export type CommitResult = { sha: string; branch: string | null }

export type SwitchResult = { branch: string }

export type FetchedRef = {
  /** git's one-character flag: ` ` fast-forward, `+` forced, `-` pruned, `t` tag, `*` new, `!` rejected, `=` up to date. */
  flag: string
  /** `<old>..<new>`, or a bracketed summary such as `[new branch]`. */
  summary: string
  /** The remote-side ref name. */
  from: string
  /** The local ref it updated, e.g. `origin/main`. */
  to: string
}

export type FetchResult = { remote: string; updatedRefs: FetchedRef[] }

export type PullResult = { before: string | null; after: string; updated: boolean }

export type PushResult = { branch: string; upstream: string | null; setUpstream: boolean }

/* ---------------------------------------------------------------- messages */

export const CREDENTIALS_NOTE =
  'Git credentials are managed by your own Git configuration (credential helper or SSH keys); OpenDeployer does not store or prompt for them.'

export const DIVERGED_NOTE =
  'The branch and its upstream have diverged. Reconcile them with your own Git tools; OpenDeployer does not merge or rebase automatically.'

export const DIRTY_TREE_NOTE =
  'The working tree has uncommitted changes that this switch would overwrite. Nothing was discarded; commit your changes first.'

export const NO_REMOTE_NOTE = 'No Remote is configured for this project, so fetch, pull, and push are unavailable.'

/** Empty tree object ids, used to unstage on an unborn branch (where `restore --staged` has no HEAD). */
const EMPTY_TREE: Record<string, string> = {
  sha1: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
  sha256: '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321',
}

/* ----------------------------------------------------------------- helpers */

const ok = <T>(value: T): RepoResult<T> => ({ ok: true, value })
const fail = <T>(kind: RepoErrorKind, message: string, files?: string[]): RepoResult<T> => ({
  ok: false,
  error: files ? { kind, message, files } : { kind, message },
})

function git(root: string, args: string[], cls: GitCommandClass = 'local'): Promise<GitRunResult> {
  return runGit({ args, cwd: root, class: cls })
}

/** Converts a failed run to a RepoResult, appending the explanation for credential failures (R11.4). */
function fromGit<T>(res: Extract<GitRunResult, { ok: false }>): RepoResult<T> {
  const { kind, message } = res.error
  if (kind === 'auth_failed') return fail(kind, joinMessage(message, CREDENTIALS_NOTE))
  return fail(kind, message)
}

function joinMessage(gitMessage: string, note: string): string {
  return gitMessage.trim() === '' ? note : `${gitMessage.trim()}\n${note}`
}

/** Contains every path in the Project_Root and returns `:(literal)` pathspecs relative to it (R10.1). */
async function pathspecs(root: string, paths: readonly string[]): Promise<RepoResult<string[]>> {
  if (!Array.isArray(paths) || paths.length === 0) return fail('invalid_path', 'Choose at least one file.')
  const base = path.resolve(root)
  const out: string[] = []
  for (const p of paths) {
    if (typeof p !== 'string' || p === '') return fail('invalid_path', 'A file path is empty.')
    let resolved: string
    try {
      resolved = await resolveProjectPath(base, p)
    } catch {
      return fail('invalid_path', 'A file path is outside the project folder.')
    }
    const rel = path.relative(base, resolved).split(path.sep).join('/')
    out.push(`:(literal)${rel === '' ? '.' : rel}`)
  }
  return ok(out)
}

/** A diff ref is a branch, tag, or commit expression; it must not be readable as a flag. */
function isSafeRef(ref: string): boolean {
  return typeof ref === 'string' && ref !== '' && !ref.startsWith('-') && !/[\s\x00-\x1f\x7f]/.test(ref)
}

async function headSha(root: string): Promise<string | null> {
  const res = await git(root, ['rev-parse', '--verify', '--quiet', 'HEAD'])
  return res.ok ? res.stdout.trim() || null : null
}

/* ------------------------------------------------------------ read (R9) */

/** `for-each-ref` over refs/heads with upstream, plus the current branch (R9.1). An unborn current branch is listed too. */
export async function listBranches(root: string): Promise<RepoResult<BranchInfo[]>> {
  const refs = await git(root, ['for-each-ref', '--format=%(refname:short)%00%(upstream:short)%00%(HEAD)', 'refs/heads'])
  if (!refs.ok) return fromGit(refs)
  const branches: BranchInfo[] = []
  for (const line of refs.stdout.split(/\r?\n/)) {
    if (line === '') continue
    const [name, upstream = '', head = ''] = line.split('\0')
    branches.push({ name, current: head.trim() === '*', upstream: upstream === '' ? null : upstream })
  }
  const current = await git(root, ['branch', '--show-current'])
  if (!current.ok) return fromGit(current)
  const name = current.stdout.trim()
  if (name !== '' && !branches.some((b) => b.name === name)) {
    // Unborn branch: HEAD names it but no ref exists yet (R9.5).
    branches.push({ name, current: true, upstream: null })
  }
  branches.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  return ok(branches)
}

/** `git status --porcelain=v2 -z --branch --untracked-files=all`, parsed (R9.2, R9.5). Always re-queries Git (R9.4). */
export async function readStatus(root: string): Promise<RepoResult<WorkingTreeStatus>> {
  const res = await git(root, ['status', '--porcelain=v2', '-z', '--branch', '--untracked-files=all'])
  if (!res.ok) return fromGit(res)
  return ok(parseStatusV2(res.stdout))
}

/** `git diff [--staged] -- <path>` for one file (R9.3). */
export async function diffFile(root: string, file: string, opts: { staged: boolean }): Promise<RepoResult<string>> {
  const spec = await pathspecs(root, [file])
  if (!spec.ok) return spec
  const res = await git(root, ['diff', ...(opts.staged ? ['--staged'] : []), '--', ...spec.value])
  return res.ok ? ok(res.stdout) : fromGit(res)
}

/** Messages of `git show HEAD:<path>` when HEAD has no such file or there is no HEAD yet. */
const NOT_AT_HEAD = /does not exist in|exists on disk, but not in|invalid object name|bad revision|unknown revision/i

/**
 * The text of one file at HEAD, from `git show HEAD:./<path>` (Source_Viewer diff baseline).
 * `null` when the file is not in HEAD or the branch is unborn. The path is contained in the
 * Project_Root and addressed relative to it, so a project inside a larger repository works.
 */
export async function readFileAtHead(root: string, file: string): Promise<RepoResult<string | null>> {
  if (typeof file !== 'string' || file === '') return fail('invalid_path', 'A file path is empty.')
  const base = path.resolve(root)
  let resolved: string
  try {
    resolved = await resolveProjectPath(base, file)
  } catch {
    return fail('invalid_path', 'A file path is outside the project folder.')
  }
  const rel = path.relative(base, resolved).split(path.sep).join('/')
  if (rel === '') return fail('invalid_path', 'Choose a file.')
  const res = await git(root, ['show', `HEAD:./${rel}`])
  if (res.ok) return ok(res.stdout)
  if (res.error.kind === 'command_failed' && NOT_AT_HEAD.test(res.error.message)) return ok(null)
  return fromGit(res)
}

/** `git diff <from> <to> [-- <paths>]` between two refs (compare and promotion review). */
export async function diffRefs(root: string, from: string, to: string, paths?: string[]): Promise<RepoResult<string>> {
  if (!isSafeRef(from) || !isSafeRef(to)) return fail('invalid_ref', 'A ref to compare is not valid.')
  const args = ['diff', from, to, '--']
  if (paths !== undefined && paths.length > 0) {
    const spec = await pathspecs(root, paths)
    if (!spec.ok) return spec
    args.push(...spec.value)
  }
  const res = await git(root, args)
  return res.ok ? ok(res.stdout) : fromGit(res)
}

/** Every configured Remote with its (redacted) URLs, from `git remote -v` (R11.6). Empty when none. */
export async function listRemotes(root: string): Promise<RepoResult<RemoteInfo[]>> {
  const res = await git(root, ['remote', '-v'])
  if (!res.ok) return fromGit(res)
  const byName = new Map<string, RemoteInfo>()
  for (const line of res.stdout.split(/\r?\n/)) {
    const m = /^(\S+)\t(.*) \((fetch|push)\)$/.exec(line)
    if (!m) continue
    const info = byName.get(m[1]) ?? { name: m[1], fetchUrl: null, pushUrl: null }
    if (m[3] === 'fetch') info.fetchUrl = m[2]
    else info.pushUrl = m[2]
    byName.set(m[1], info)
  }
  return ok([...byName.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)))
}

/* ------------------------------------------------- stage and commit (R10) */

/** `git add -- <paths>`; every path is contained in the Project_Root first (R10.1). */
export async function stage(root: string, paths: string[]): Promise<RepoResult<void>> {
  const spec = await pathspecs(root, paths)
  if (!spec.ok) return spec
  const res = await git(root, ['add', '--', ...spec.value])
  return res.ok ? ok(undefined) : fromGit(res)
}

/**
 * `git restore --staged -- <paths>` to unstage (inverse of stage). On an unborn
 * branch there is no HEAD to restore from, so the empty tree is the source.
 */
export async function unstage(root: string, paths: string[]): Promise<RepoResult<void>> {
  const spec = await pathspecs(root, paths)
  if (!spec.ok) return spec
  const args = ['restore', '--staged']
  if ((await headSha(root)) === null) {
    const format = await git(root, ['rev-parse', '--show-object-format'])
    const tree = EMPTY_TREE[format.ok ? format.stdout.trim() : 'sha1'] ?? EMPTY_TREE.sha1
    args.push(`--source=${tree}`)
  }
  const res = await git(root, [...args, '--', ...spec.value])
  return res.ok ? ok(undefined) : fromGit(res)
}

/** `git commit --message=<message>` of the staged changes (R10.2). Rejects an empty message (R10.3) or nothing staged (R10.4). */
export async function commit(root: string, message: string): Promise<RepoResult<CommitResult>> {
  if (typeof message !== 'string' || message.trim() === '') {
    return fail('empty_message', 'A commit message is required.')
  }
  const status = await readStatus(root)
  if (!status.ok) return status
  if (status.value.staged.length === 0) return fail('nothing_staged', 'There is nothing staged to commit.')
  const res = await git(root, ['commit', `--message=${message}`])
  if (!res.ok) return fromGit(res)
  const sha = await headSha(root)
  if (sha === null) return fail('command_failed', 'The commit was created but HEAD could not be read.')
  return ok({ sha, branch: status.value.currentBranch })
}

/* ---------------------------------------------------------- branches (R10) */

/** `git switch -c <name>` from the current branch (R10.5). */
export async function createBranch(root: string, name: string): Promise<RepoResult<void>> {
  const check = isValidBranchName(name)
  if (!check.ok) return fail('invalid_branch', check.reason)
  const res = await git(root, ['switch', '-c', name])
  return res.ok ? ok(undefined) : fromGit(res)
}

/**
 * `git switch <name>` (R10.6). Never passes `--force` or `--discard-changes`;
 * when Git refuses because local changes would be overwritten, a `dirty_tree`
 * error is returned and nothing is discarded (R10.7).
 */
export async function switchBranch(root: string, name: string): Promise<RepoResult<SwitchResult>> {
  const check = isValidBranchName(name)
  if (!check.ok) return fail('invalid_branch', check.reason)
  const res = await git(root, ['switch', name])
  if (!res.ok) {
    if (res.error.kind === 'dirty_tree') return fail('dirty_tree', joinMessage(res.error.message, DIRTY_TREE_NOTE))
    return fromGit(res)
  }
  return ok({ branch: name })
}

/* -------------------------------------------------------------- sync (R11) */

/** Resolves the remotes list, failing with `no_remote` when none is configured (R11.6). */
async function requireRemotes(root: string): Promise<RepoResult<RemoteInfo[]>> {
  const remotes = await listRemotes(root)
  if (!remotes.ok) return remotes
  if (remotes.value.length === 0) return fail('no_remote', NO_REMOTE_NOTE)
  return remotes
}

/** Parses the ref-update lines git fetch prints on stderr, e.g. ` * [new branch]  main -> origin/main`. */
export function parseFetchOutput(stderr: string): FetchedRef[] {
  const refs: FetchedRef[] = []
  for (const line of stderr.split(/\r?\n/)) {
    const m = /^ ([ +\-t*!=]) (\[[^\]]+\]|\S+)\s+(\S+)\s+->\s+(\S+)/.exec(line)
    if (m) refs.push({ flag: m[1], summary: m[2], from: m[3], to: m[4] })
  }
  return refs
}

/** `git fetch <remote>` (network); reports the updated refs (R11.1). */
export async function fetch(root: string, remote: string): Promise<RepoResult<FetchResult>> {
  const check = isValidRemoteName(remote)
  if (!check.ok) return fail('invalid_remote', check.reason)
  const remotes = await requireRemotes(root)
  if (!remotes.ok) return remotes
  if (!remotes.value.some((r) => r.name === remote)) return fail('no_remote', `No Remote named "${remote}" is configured.`)
  const res = await git(root, ['fetch', remote], 'network')
  if (!res.ok) return fromGit(res)
  return ok({ remote, updatedRefs: parseFetchOutput(res.stderr) })
}

/**
 * `git pull --ff-only --no-rebase` for the current branch's upstream (R11.2).
 * Never merges or rebases: a diverged branch yields `non_fast_forward` (R11.7),
 * and a conflict reports the conflicting files without resolving them (R11.5).
 */
export async function pull(root: string): Promise<RepoResult<PullResult>> {
  const remotes = await requireRemotes(root)
  if (!remotes.ok) return remotes
  const status = await readStatus(root)
  if (!status.ok) return status
  if (status.value.currentBranch === null) return fail('detached_head', 'Pull needs a current branch; HEAD is detached.')
  if (status.value.upstream === null) {
    return fail('no_upstream', `The branch "${status.value.currentBranch}" has no upstream to pull from.`)
  }
  const before = await headSha(root)
  const res = await git(root, ['pull', '--ff-only', '--no-rebase'], 'network')
  if (!res.ok) {
    const { kind, message } = res.error
    if (kind === 'non_fast_forward') return fail(kind, joinMessage(message, DIVERGED_NOTE))
    if (kind === 'conflict') {
      const after = await readStatus(root)
      const files = after.ok ? after.value.changed.filter(isUnmerged).map((f) => f.path) : []
      const list = files.length > 0 ? ` Conflicting files: ${files.join(', ')}.` : ''
      return fail(kind, `The pull stopped on a merge conflict.${list} OpenDeployer does not resolve conflicts.`, files)
    }
    return fromGit(res)
  }
  const after = await headSha(root)
  if (after === null) return fail('command_failed', 'The pull finished but HEAD could not be read.')
  return ok({ before, after, updated: before !== after })
}

/**
 * Pushes the current branch (R11.3). With an upstream configured, runs
 * `git push <remote> HEAD:<merge ref>` against exactly that upstream. Without
 * one, fails with `no_upstream` unless the caller confirmed `setUpstream`, in
 * which case it runs `git push --set-upstream <remote> <branch>`. Never forces.
 */
export async function push(root: string, opts: { setUpstream?: { remote: string } } = {}): Promise<RepoResult<PushResult>> {
  const remotes = await requireRemotes(root)
  if (!remotes.ok) return remotes
  const status = await readStatus(root)
  if (!status.ok) return status
  const branch = status.value.currentBranch
  if (branch === null) return fail('detached_head', 'Push needs a current branch; HEAD is detached.')
  if (!status.value.hasCommits) return fail('no_commits', 'There are no commits to push yet.')

  if (status.value.upstream === null) {
    if (!opts.setUpstream) {
      return fail('no_upstream', `The branch "${branch}" has no upstream. Choose a Remote to set one.`)
    }
    const remote = opts.setUpstream.remote
    const check = isValidRemoteName(remote)
    if (!check.ok) return fail('invalid_remote', check.reason)
    if (!remotes.value.some((r) => r.name === remote)) return fail('no_remote', `No Remote named "${remote}" is configured.`)
    const res = await git(root, ['push', '--set-upstream', remote, branch], 'network')
    if (!res.ok) return fromGit(res)
    const after = await readStatus(root)
    return ok({ branch, upstream: after.ok ? after.value.upstream : null, setUpstream: true })
  }

  const remoteCfg = await git(root, ['config', '--get', `branch.${branch}.remote`])
  const mergeCfg = await git(root, ['config', '--get', `branch.${branch}.merge`])
  const remote = remoteCfg.ok ? remoteCfg.stdout.trim() : ''
  const mergeRef = mergeCfg.ok ? mergeCfg.stdout.trim() : ''
  if (remote === '' || mergeRef === '' || remote.startsWith('-') || mergeRef.startsWith('-')) {
    return fail('no_upstream', `The upstream of "${branch}" could not be read from the Git configuration.`)
  }
  const res = await git(root, ['push', remote, `HEAD:${mergeRef}`], 'network')
  if (!res.ok) return fromGit(res)
  return ok({ branch, upstream: status.value.upstream, setUpstream: false })
}
