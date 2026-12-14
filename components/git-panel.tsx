'use client'

import { useId, useState, type FormEvent } from 'react'
import useSWR from 'swr'
import { Button } from '@/components/ui/button'
import {
  checkBranchName,
  checkCommit,
  checkIdentity,
  defaultRemoteName,
  describeBranch,
  describeGitFailure,
  diffLineKind,
  isTreeClean,
  requestGitJson,
  statusLabel,
  syncDisabledReason,
  type GitFailureView,
  type GitFile,
  type GitPanelData,
  type GitRemote,
} from '@/lib/projects/git-view'
import { cn } from '@/lib/utils'

const INPUT_CLASS =
  'h-8 w-full rounded-md border bg-background px-3 text-sm text-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/50 aria-invalid:border-destructive'

const DIFF_LINE_CLASS = {
  add: 'text-green-700 dark:text-green-400',
  remove: 'text-destructive',
  hunk: 'text-muted-foreground',
  meta: 'font-medium',
  context: '',
} as const

const PANEL_CLASS = 'flex flex-col gap-3 rounded-lg border p-4'

/** The configured Remotes with their fetch URLs, or a note when there are none. */
export function RemoteList({ remotes }: { remotes: readonly GitRemote[] }) {
  if (remotes.length === 0) return <p className="text-sm text-muted-foreground">This project has no Remote.</p>
  return (
    <ul className="divide-y rounded-lg border">
      {remotes.map((remote) => (
        <li key={remote.name} className="flex items-center gap-3 px-4 py-2 text-xs">
          <span className="shrink-0 font-mono font-medium">{remote.name}</span>
          <span className="min-w-0 truncate font-mono text-muted-foreground" title={remote.fetchUrl ?? undefined}>
            {remote.fetchUrl ?? remote.pushUrl ?? 'No URL'}
          </span>
        </li>
      ))}
    </ul>
  )
}

/**
 * The Git tab: Branches, Working tree and commit, and Remote panels (R3.7, R9 to R11, R24).
 * Fetch, Pull, and Push render only when the project has a Remote.
 */
export function GitPanel({ projectId }: { projectId: string }) {
  const base = `/api/projects/${encodeURIComponent(projectId)}/git`
  const git = useSWR<GitPanelData>(base, (url: string) => requestGitJson<GitPanelData>(url, {}, 'Could not load Git status.'))
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<GitFailureView | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [message, setMessage] = useState('')
  const [commitError, setCommitError] = useState<string | null>(null)
  const [branchName, setBranchName] = useState('')
  const [branchError, setBranchError] = useState<string | null>(null)
  const [needsIdentity, setNeedsIdentity] = useState(false)
  const commitId = useId()
  const branchId = useId()

  const data = git.data ?? null

  /** Runs one action: clears old messages, records a failure, and refreshes the panel afterwards. */
  async function act(run: () => Promise<string | null>, fallback: string): Promise<boolean> {
    setBusy(true)
    setFailure(null)
    setNotice(null)
    try {
      setNotice(await run())
      return true
    } catch (caught) {
      const view = describeGitFailure(caught, fallback)
      if (view.needsIdentity) setNeedsIdentity(true)
      setFailure(view)
      return false
    } finally {
      setBusy(false)
      await git.mutate()
    }
  }

  const post = (path: string, body?: unknown, fallback = 'The Git action failed.') =>
    requestGitJson(`${base}/${path}`, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) }, fallback)

  function stage(op: 'stage' | 'unstage', paths: string[]) {
    if (paths.length === 0) return
    void act(async () => {
      await post('stage', { op, paths }, op === 'stage' ? 'Could not stage the files.' : 'Could not unstage the files.')
      return null
    }, 'The Git action failed.')
  }

  async function commit() {
    const checked = checkCommit(message, data?.status.staged.length ?? 0)
    if (!checked.ok) return setCommitError(checked.message)
    setCommitError(null)
    const ok = await act(async () => {
      await post('commit', { message: checked.message }, 'Could not commit.')
      return 'Committed.'
    }, 'Could not commit.')
    if (ok) setMessage('')
  }

  async function saveIdentity(identity: { name: string; email: string }) {
    const ok = await act(async () => {
      await post('identity', identity, 'Could not save the Git identity.')
      return 'Git identity saved. You can commit now.'
    }, 'Could not save the Git identity.')
    if (ok) setNeedsIdentity(false)
  }

  async function branch(op: 'create' | 'switch', name: string) {
    const checked = checkBranchName(name)
    if (!checked.ok) return setBranchError(checked.message)
    setBranchError(null)
    const ok = await act(async () => {
      await post('branch', { op, name: checked.name }, op === 'create' ? 'Could not create the branch.' : 'Could not switch branches.')
      return op === 'create' ? `Created and switched to ${checked.name}.` : `Switched to ${checked.name}.`
    }, 'The Git action failed.')
    if (ok && op === 'create') setBranchName('')
  }

  function sync(kind: 'fetch' | 'pull' | 'push', body?: unknown) {
    void act(async () => {
      await post(kind, body, `Could not ${kind}.`)
      return kind === 'fetch' ? 'Fetched.' : kind === 'pull' ? 'Pulled.' : 'Pushed.'
    }, `Could not ${kind}.`)
  }

  const noRemote = data ? syncDisabledReason(data.hasRemote) : null
  const remoteName = data ? defaultRemoteName(data.remotes) : null
  const showIdentity = data !== null && (needsIdentity || !data.identitySet)

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-sm font-semibold">Git</h2>
        <Button variant="outline" size="sm" disabled={git.isValidating || busy} onClick={() => git.mutate()}>
          {git.isValidating ? 'Refreshing…' : 'Refresh'}
        </Button>
      </div>

      {git.error ? (
        <p role="alert" className="text-sm text-destructive">
          {describeGitFailure(git.error, 'Could not load Git status.').message}
        </p>
      ) : null}
      {git.isLoading && !data ? <p className="text-sm text-muted-foreground">Loading Git status…</p> : null}

      {data ? (
        <>
          <section aria-label="Branches" data-slot="git-branches-panel" className={PANEL_CLASS}>
            <h3 className="text-sm font-semibold">Branches</h3>
            <p className="text-sm" data-testid="git-branch-line">
              {describeBranch(data.status)}
            </p>
            {!data.status.hasCommits ? (
              <p className="text-sm text-muted-foreground">This repository has no commits yet. Stage files and make the first commit.</p>
            ) : null}
            {data.branches.length > 0 ? (
              <ul className="divide-y rounded-lg border">
                {data.branches.map((b) => (
                  <li key={b.name} className="flex items-center justify-between gap-3 px-4 py-2 text-sm">
                    <span className="min-w-0 truncate font-mono text-xs">
                      {b.name}
                      {b.upstream ? <span className="text-muted-foreground"> → {b.upstream}</span> : null}
                    </span>
                    {b.current ? (
                      <span className="shrink-0 text-xs text-muted-foreground">Current</span>
                    ) : (
                      <Button variant="outline" size="xs" disabled={busy} onClick={() => void branch('switch', b.name)}>
                        Switch
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            ) : null}
            <div className="flex flex-wrap items-end gap-2">
              <div className="flex min-w-48 flex-1 flex-col gap-1">
                <label htmlFor={branchId} className="text-xs font-medium">
                  New branch
                </label>
                <input
                  id={branchId}
                  value={branchName}
                  aria-invalid={branchError ? true : undefined}
                  onChange={(event) => setBranchName(event.target.value)}
                  className={INPUT_CLASS}
                />
              </div>
              <Button size="sm" disabled={busy} onClick={() => void branch('create', branchName)}>
                Create and switch
              </Button>
            </div>
            {branchError ? (
              <p role="alert" className="text-xs text-destructive">
                {branchError}
              </p>
            ) : null}
          </section>

          <section aria-label="Working tree and commit" data-slot="git-working-tree-panel" className={PANEL_CLASS}>
            <h3 className="text-sm font-semibold">Working tree and commit</h3>
            {isTreeClean(data.status) ? <p className="text-sm text-muted-foreground">The working tree is clean.</p> : null}
            <FileList
              projectBase={base}
              title="Staged"
              files={data.status.staged}
              staged
              actionLabel="Unstage"
              disabled={busy}
              onAction={(paths) => stage('unstage', paths)}
              side="index"
            />
            <FileList
              projectBase={base}
              title="Changed"
              files={data.status.changed}
              actionLabel="Stage"
              disabled={busy}
              onAction={(paths) => stage('stage', paths)}
              side="worktree"
            />
            <FileList
              projectBase={base}
              title="Untracked"
              files={data.status.untracked}
              actionLabel="Stage"
              disabled={busy}
              onAction={(paths) => stage('stage', paths)}
              side="worktree"
              noDiff
            />
            <label htmlFor={commitId} className="text-xs font-medium">
              Commit message
            </label>
            <textarea
              id={commitId}
              value={message}
              rows={2}
              aria-invalid={commitError ? true : undefined}
              onChange={(event) => setMessage(event.target.value)}
              className={cn(INPUT_CLASS, 'h-auto py-1.5')}
            />
            {commitError ? (
              <p role="alert" className="text-xs text-destructive">
                {commitError}
              </p>
            ) : null}
            <div>
              <Button size="sm" disabled={busy} onClick={() => void commit()}>
                {busy ? 'Working…' : `Commit${data.status.staged.length > 0 ? ` (${data.status.staged.length})` : ''}`}
              </Button>
            </div>
            {showIdentity ? (
              <IdentityPrompt
                message={
                  failure?.needsIdentity
                    ? failure.message
                    : 'Git needs your name and email before committing. Enter them to continue.'
                }
                disabled={busy}
                onSubmit={(identity) => void saveIdentity(identity)}
              />
            ) : null}
          </section>

          <section aria-label="Remote" data-slot="git-remote-panel" className={PANEL_CLASS}>
            <h3 className="text-sm font-semibold">Remote</h3>
            {noRemote ? (
              <p className="text-sm text-muted-foreground">{noRemote} Add one with Git to fetch, pull, and push.</p>
            ) : (
              <>
                <RemoteList remotes={data.remotes} />
                <div className="flex flex-wrap items-center gap-2">
                  <Button variant="outline" size="sm" disabled={busy} onClick={() => sync('fetch')}>
                    Fetch
                  </Button>
                  <Button variant="outline" size="sm" disabled={busy} onClick={() => sync('pull')}>
                    Pull
                  </Button>
                  <Button variant="outline" size="sm" disabled={busy} onClick={() => sync('push')}>
                    Push
                  </Button>
                  {failure?.needsUpstream && remoteName ? (
                    <Button size="sm" disabled={busy} onClick={() => sync('push', { setUpstream: { remote: remoteName } })}>
                      Push and track {remoteName}
                    </Button>
                  ) : null}
                </div>
              </>
            )}
          </section>
        </>
      ) : null}

      {failure && !failure.needsIdentity ? (
        <div role="alert" className="flex flex-col gap-1 text-sm text-destructive">
          <p>{failure.message}</p>
          {failure.files.length > 0 ? (
            <ul className="list-disc pl-5 font-mono text-xs">
              {failure.files.map((file) => (
                <li key={file}>{file}</li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
      {notice ? (
        <p role="status" className="text-sm text-muted-foreground">
          {notice}
        </p>
      ) : null}
    </div>
  )
}

function FileList({
  projectBase,
  title,
  files,
  staged = false,
  actionLabel,
  disabled,
  onAction,
  side,
  noDiff = false,
}: {
  projectBase: string
  title: string
  files: readonly GitFile[]
  staged?: boolean
  actionLabel: string
  disabled: boolean
  onAction: (paths: string[]) => void
  side: 'index' | 'worktree'
  noDiff?: boolean
}) {
  const [open, setOpen] = useState<string | null>(null)
  if (files.length === 0) return null
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-xs font-semibold text-muted-foreground">
          {title} ({files.length})
        </h3>
        <Button variant="outline" size="xs" disabled={disabled} onClick={() => onAction(files.map((f) => f.path))}>
          {actionLabel} all
        </Button>
      </div>
      <ul className="divide-y rounded-lg border">
        {files.map((file) => (
          <li key={`${file.path}`} className="flex flex-col gap-2 px-4 py-2">
            <div className="flex items-center justify-between gap-3 text-xs">
              <span className="min-w-0 truncate font-mono" title={file.path}>
                {file.path}
              </span>
              <span className="flex shrink-0 items-center gap-2">
                <span className="text-muted-foreground">{statusLabel(side === 'index' ? file.index : file.worktree)}</span>
                {noDiff ? null : (
                  <Button variant="ghost" size="xs" onClick={() => setOpen(open === file.path ? null : file.path)}>
                    {open === file.path ? 'Hide diff' : 'Diff'}
                  </Button>
                )}
                <Button variant="outline" size="xs" disabled={disabled} onClick={() => onAction([file.path])}>
                  {actionLabel}
                </Button>
              </span>
            </div>
            {open === file.path ? <DiffView projectBase={projectBase} path={file.path} staged={staged} /> : null}
          </li>
        ))}
      </ul>
    </div>
  )
}

function DiffView({ projectBase, path, staged }: { projectBase: string; path: string; staged: boolean }) {
  const url = `${projectBase}/diff?path=${encodeURIComponent(path)}${staged ? '&staged=1' : ''}`
  const diff = useSWR<{ diff: string }>(url, (u: string) => requestGitJson<{ diff: string }>(u, {}, 'Could not load the diff.'))
  if (diff.error) {
    return (
      <p role="alert" className="text-xs text-destructive">
        {describeGitFailure(diff.error, 'Could not load the diff.').message}
      </p>
    )
  }
  if (!diff.data) return <p className="text-xs text-muted-foreground">Loading diff…</p>
  if (diff.data.diff.trim() === '') return <p className="text-xs text-muted-foreground">No line changes to show.</p>
  return (
    <pre className="max-h-72 overflow-auto rounded-md bg-muted/40 p-2 font-mono text-xs">
      {diff.data.diff.split('\n').map((line, index) => (
        <div key={index} className={DIFF_LINE_CLASS[diffLineKind(line)]}>
          {line || ' '}
        </div>
      ))}
    </pre>
  )
}

/** Asks for the Git identity with inline validation (R24.2, R24.5). */
export function IdentityPrompt({
  message,
  disabled,
  onSubmit,
}: {
  message: string
  disabled: boolean
  onSubmit: (identity: { name: string; email: string }) => void
}) {
  const nameId = useId()
  const emailId = useId()
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [error, setError] = useState<{ field: 'name' | 'email'; message: string } | null>(null)

  function submit(event: FormEvent) {
    event.preventDefault()
    const checked = checkIdentity(name, email)
    if (!checked.ok) return setError({ field: checked.field, message: checked.message })
    setError(null)
    onSubmit({ name: checked.name, email: checked.email })
  }

  return (
    <form onSubmit={submit} noValidate className="flex flex-col gap-2 rounded-lg border p-3">
      <p className="text-sm">{message}</p>
      <div className="flex flex-wrap gap-2">
        <label htmlFor={nameId} className="sr-only">
          Git user name
        </label>
        <input
          id={nameId}
          value={name}
          placeholder="Name"
          aria-invalid={error?.field === 'name' ? true : undefined}
          onChange={(event) => setName(event.target.value)}
          className={cn(INPUT_CLASS, 'max-w-56')}
        />
        <label htmlFor={emailId} className="sr-only">
          Git user email
        </label>
        <input
          id={emailId}
          type="email"
          value={email}
          placeholder="Email"
          aria-invalid={error?.field === 'email' ? true : undefined}
          onChange={(event) => setEmail(event.target.value)}
          className={cn(INPUT_CLASS, 'max-w-56')}
        />
        <Button type="submit" size="sm" disabled={disabled}>
          Save identity
        </Button>
      </div>
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error.message}
        </p>
      ) : null}
    </form>
  )
}
