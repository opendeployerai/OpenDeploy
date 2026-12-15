/**
 * Browser-safe helpers for the Git panel (task 18.3).
 * Pure functions plus one small fetch wrapper, so they can be tested without a DOM.
 */

export type GitBranch = { name: string; current: boolean; upstream: string | null }
export type GitRemote = { name: string; fetchUrl: string | null; pushUrl: string | null }
export type GitFile = {
  path: string
  index: string
  worktree: string
  kind: 'tracked' | 'untracked' | 'ignored'
  origPath?: string
}
export type GitStatus = {
  currentBranch: string | null
  upstream: string | null
  ahead: number
  behind: number
  hasCommits: boolean
  staged: GitFile[]
  changed: GitFile[]
  untracked: GitFile[]
}

/** The `GET /api/projects/[id]/git` response. */
export type GitPanelData = {
  currentBranch: string | null
  branches: GitBranch[]
  status: GitStatus
  remotes: GitRemote[]
  hasRemote: boolean
  identitySet: boolean
}

/** An error from the Git routes that keeps the structured fields the panel reacts to. */
export class GitApiError extends Error {
  readonly status: number
  readonly code: string | null
  readonly files: string[]
  readonly missing: string[]

  constructor(message: string, status: number, body: Record<string, unknown>) {
    super(message)
    this.name = 'GitApiError'
    this.status = status
    this.code = typeof body.code === 'string' ? body.code : null
    this.files = stringList(body.files)
    this.missing = stringList(body.missing)
  }
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []
}

/** Sends a request and returns its JSON, or throws a `GitApiError` that keeps `files` and `missing`. */
export async function requestGitJson<T>(url: string, init: RequestInit = {}, fallback = 'Request failed.'): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: init.body !== undefined ? { 'Content-Type': 'application/json', ...init.headers } : init.headers,
  })
  const body: unknown = await response.json().catch(() => null)
  if (!response.ok) {
    const record = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {}
    const message = typeof record.error === 'string' && record.error.trim() !== '' ? record.error : fallback
    throw new GitApiError(message, response.status, record)
  }
  return body as T
}

export type GitFailureView = {
  code: string | null
  message: string
  /** Conflicting or blocking files, shown as a list (R11.5, R10.7). */
  files: string[]
  /** True when the Git identity is missing, so the panel shows the identity prompt (R24.2). */
  needsIdentity: boolean
  /** True when a push can be retried by confirming an upstream (no_upstream). */
  needsUpstream: boolean
}

const FAILURE_HINTS: Record<string, string> = {
  dirty_tree: 'You have uncommitted changes. Commit or discard them, then try again.',
  non_fast_forward: 'The remote has commits you do not have. Pull first, then push.',
  conflict: 'Git found conflicts. Resolve them outside OpenDeployer, then commit.',
  auth_failed: 'Git could not sign in to the remote. Check your Git credentials and try again.',
  no_remote: 'This project has no Remote. Add one with git remote add.',
}

/** Turns a thrown error into what the panel shows. Server messages win; hints fill an empty one. */
export function describeGitFailure(error: unknown, fallback: string): GitFailureView {
  if (error instanceof GitApiError) {
    const code = error.code
    const message = error.message.trim() !== '' ? error.message : ((code && FAILURE_HINTS[code]) ?? fallback)
    return {
      code,
      message,
      files: error.files,
      needsIdentity: code === 'identity_required',
      needsUpstream: code === 'no_upstream',
    }
  }
  const message = error instanceof Error && error.message ? error.message : fallback
  return { code: null, message, files: [], needsIdentity: false, needsUpstream: false }
}

/** Mirrors the server rule (R24.5): a non-empty name and an email with exactly one "@". */
export function checkIdentity(
  name: string,
  email: string,
): { ok: true; name: string; email: string } | { ok: false; field: 'name' | 'email'; message: string } {
  if (name.trim() === '') return { ok: false, field: 'name', message: 'Enter your name.' }
  const parts = email.split('@')
  if (parts.length !== 2 || parts[0].trim() === '' || parts[1].trim() === '') {
    return { ok: false, field: 'email', message: 'Enter an email with exactly one "@", such as you@example.com.' }
  }
  return { ok: true, name: name.trim(), email: email.trim() }
}

/** Checks the commit box before sending (R10.3, R10.4). */
export function checkCommit(message: string, stagedCount: number): { ok: true; message: string } | { ok: false; message: string } {
  if (message.trim() === '') return { ok: false, message: 'Enter a commit message.' }
  if (stagedCount === 0) return { ok: false, message: 'Stage at least one file to commit.' }
  return { ok: true, message: message.trim() }
}

/** Checks a new branch name before sending. */
export function checkBranchName(name: string): { ok: true; name: string } | { ok: false; message: string } {
  const trimmed = name.trim()
  if (trimmed === '') return { ok: false, message: 'Enter a branch name.' }
  if (/\s/.test(trimmed)) return { ok: false, message: 'A branch name cannot contain spaces.' }
  return { ok: true, name: trimmed }
}

const CODE_LABELS: Record<string, string> = {
  M: 'Modified',
  T: 'Type changed',
  A: 'Added',
  D: 'Deleted',
  R: 'Renamed',
  C: 'Copied',
  U: 'Conflict',
  '?': 'Untracked',
}

/** A short label for one side of a file's status (' ' means unchanged on that side). */
export function statusLabel(code: string): string {
  return CODE_LABELS[code] ?? ''
}

/** The branch line: name, upstream, and how far ahead or behind it is (R9.1, R9.5). */
export function describeBranch(status: Pick<GitStatus, 'currentBranch' | 'upstream' | 'ahead' | 'behind' | 'hasCommits'>): string {
  const name = status.currentBranch ?? 'Detached HEAD'
  const parts = [name]
  if (!status.hasCommits) parts.push('no commits yet')
  if (status.upstream) {
    parts.push(`tracking ${status.upstream}`)
    if (status.ahead > 0) parts.push(`${status.ahead} ahead`)
    if (status.behind > 0) parts.push(`${status.behind} behind`)
  } else {
    parts.push('no upstream')
  }
  return parts.join(' · ')
}

/** Whether the working tree has nothing to show (R9.4). */
export function isTreeClean(status: Pick<GitStatus, 'staged' | 'changed' | 'untracked'>): boolean {
  return status.staged.length === 0 && status.changed.length === 0 && status.untracked.length === 0
}

/** Fetch, pull, and push need a Remote (R11.6). Returns the reason a sync action is off, or null. */
export function syncDisabledReason(hasRemote: boolean): string | null {
  return hasRemote ? null : 'This project has no Remote.'
}

/** Picks the Remote to confirm as upstream: `origin` when present, else the first. */
export function defaultRemoteName(remotes: readonly GitRemote[]): string | null {
  return (remotes.find((r) => r.name === 'origin') ?? remotes[0])?.name ?? null
}

/** Colors for one line of a unified diff. */
export function diffLineKind(line: string): 'add' | 'remove' | 'hunk' | 'meta' | 'context' {
  if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ') || line.startsWith('index ')) return 'meta'
  if (line.startsWith('@@')) return 'hunk'
  if (line.startsWith('+')) return 'add'
  if (line.startsWith('-')) return 'remove'
  return 'context'
}
