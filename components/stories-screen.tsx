'use client'

import { GitBranch } from 'lucide-react'
import Link from 'next/link'
import { Fragment, useId, useState, type FormEvent } from 'react'
import useSWR from 'swr'
import { AgentBadge } from '@/components/agent-badge'
import { Button } from '@/components/ui/button'
import { StatusPill } from '@/components/ui/status-pill'
import { featureBranchName } from '@/lib/git/refs'
import {
  buildCommitBody,
  checkCommitForm,
  checkStoryTitle,
  classifyCommitFailure,
  currentStageLabel,
  describePush,
  isSelectableChange,
  pruneSelection,
  requestStoryJson,
  storyStageEnvironments,
  type BoardColumnLike,
  type CommitChangeRow,
  type CommitFailureView,
  type PushOutcome,
  type StoryRow,
  STORY_TITLE_MAX_LENGTH,
} from '@/lib/projects/stories-view'
import { cn } from '@/lib/utils'

const INPUT_CLASS =
  'h-8 w-full rounded-md border bg-background px-3 text-sm text-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/50 aria-invalid:border-destructive'

type StoriesResponse = { stories: StoryRow[] }
type PipelineResponse = { pipeline: unknown; board: BoardColumnLike[] | null }
type EnvironmentRow = { id: string; label: string }
type LocalChangesResponse = { status: string; message?: string; changes?: CommitChangeRow[] }
type OrgChangesResponse = { changes: { id: string; type: string; name: string; kind: 'changed' | 'deleted' }[] }

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

function fetcher<T>(fallback: string) {
  return (url: string) => requestStoryJson<T>(url, {}, fallback)
}

/** The standalone User stories page: its own header around the `StoriesPanel`. */
export function StoriesScreen({ projectId }: { projectId: string }) {
  return (
    <div className="flex min-h-screen flex-col">
      <header className="border-b">
        <div className="mx-auto flex w-full max-w-5xl flex-col gap-3 px-6 py-6 md:px-10">
          <Link
            href={`/projects/${encodeURIComponent(projectId)}`}
            className="w-fit text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
          >
            ← Project
          </Link>
          <div className="flex flex-col gap-1">
            <h1 className="text-xl font-semibold tracking-tight">User stories</h1>
            <p className="text-sm text-muted-foreground">{STORIES_INTRO}</p>
          </div>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-6 px-6 py-8 md:px-10">
        <StoriesPanel projectId={projectId} />
      </main>
    </div>
  )
}

export const STORIES_INTRO =
  'Each story has its own feature branch. Commit components to a story from your local changes or from an org.'

/** The create form and the story list with commit panels, without a page header (the User stories tab). */
export function StoriesPanel({ projectId }: { projectId: string }) {
  const base = `/api/projects/${encodeURIComponent(projectId)}`
  const stories = useSWR<StoriesResponse>(`${base}/stories`, fetcher('Could not load user stories.'))
  const pipeline = useSWR<PipelineResponse>(`${base}/pipeline`, fetcher('Could not load the pipeline.'))
  const environments = useSWR<{ environments: EnvironmentRow[] }>('/api/environments', fetcher('Could not load environments.'))
  const [committing, setCommitting] = useState<string | null>(null)

  const stageEnvironments = storyStageEnvironments(pipeline.data?.board ?? null)
  const environmentLabels = new Map((environments.data?.environments ?? []).map((e) => [e.id, e.label]))

  return (
    <div className="flex flex-col gap-6">
      <CreateStoryForm base={base} onCreated={() => stories.mutate()} />
      <StoriesList
        stories={stories.data?.stories ?? null}
        isLoading={stories.isLoading}
        error={stories.error ? errorMessage(stories.error, 'Could not load user stories.') : null}
        stageLabel={(id) => currentStageLabel(id, stageEnvironments, environmentLabels)}
        committing={committing}
        onToggleCommit={(id) => setCommitting((current) => (current === id ? null : id))}
        renderCommit={(story) => (
          <CommitPanel
            base={base}
            story={story}
            environments={environments.data?.environments ?? []}
            onCommitted={() => stories.mutate()}
          />
        )}
      />
    </div>
  )
}

function CreateStoryForm({ base, onCreated }: { base: string; onCreated: () => void }) {
  const titleId = useId()
  const errorId = useId()
  const [title, setTitle] = useState('')
  const [fieldError, setFieldError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  async function submit(event: FormEvent) {
    event.preventDefault()
    setError(null)
    const checked = checkStoryTitle(title)
    if (!checked.ok) return setFieldError(checked.message)
    setFieldError(null)
    setSaving(true)
    try {
      await requestStoryJson(`${base}/stories`, { method: 'POST', body: JSON.stringify({ title: checked.title }) }, 'Could not create the user story.')
      setTitle('')
      onCreated()
    } catch (caught) {
      setError(errorMessage(caught, 'Could not create the user story.'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <form onSubmit={submit} noValidate className="flex flex-col gap-2 rounded-lg border p-4" aria-label="Create user story">
      <label htmlFor={titleId} className="text-xs font-medium">
        New user story title
      </label>
      <div className="flex flex-wrap gap-2">
        <input
          id={titleId}
          value={title}
          maxLength={STORY_TITLE_MAX_LENGTH * 2}
          aria-invalid={fieldError ? true : undefined}
          aria-describedby={fieldError ? errorId : undefined}
          onChange={(event) => setTitle(event.target.value)}
          className={cn(INPUT_CLASS, 'max-w-md')}
        />
        <Button type="submit" size="sm" disabled={saving}>
          {saving ? 'Creating…' : 'Create story'}
        </Button>
      </div>
      {fieldError ? (
        <p id={errorId} role="alert" className="text-xs text-destructive">
          {fieldError}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
    </form>
  )
}

/** The loading, error, empty, and populated states of the story list (R19.1). */
export function StoriesList({
  stories,
  isLoading,
  error,
  stageLabel,
  committing,
  onToggleCommit,
  renderCommit,
}: {
  stories: readonly StoryRow[] | null
  isLoading: boolean
  error: string | null
  stageLabel: (storyId: string) => string
  committing: string | null
  onToggleCommit: (storyId: string) => void
  renderCommit: (story: StoryRow) => React.ReactNode
}) {
  return (
    <section aria-labelledby="stories-heading" className="flex flex-col gap-3">
      <h2 id="stories-heading" className="sr-only">
        User stories
      </h2>
      {error ? (
        <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {isLoading && !stories ? <p className="text-sm text-muted-foreground">Loading user stories…</p> : null}
      {stories && stories.length === 0 ? (
        <p className="text-sm text-muted-foreground">No user stories yet. Create one above to get a feature branch.</p>
      ) : null}
      {stories && stories.length > 0 ? (
        <div className="overflow-x-auto rounded-lg border">
          <table data-slot="stories-table" className="w-full border-collapse text-sm">
            <thead className="bg-muted/40 text-left text-xs text-muted-foreground">
              <tr className="border-b">
                <th scope="col" className="px-4 py-2 font-medium">
                  ID
                </th>
                <th scope="col" className="px-3 py-2 font-medium">
                  Title
                </th>
                <th scope="col" className="px-3 py-2 font-medium">
                  Feature branch
                </th>
                <th scope="col" className="px-3 py-2 text-right font-medium">
                  Components
                </th>
                <th scope="col" className="px-3 py-2 font-medium">
                  Stage
                </th>
                <th scope="col" className="px-4 py-2">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {stories.map((story) => {
                const stage = stageLabel(story.id)
                const components =
                  story.changeList.length === 0 ? 'No components committed yet.' : story.changeList.join(', ')
                return (
                  <Fragment key={story.id}>
                    <tr data-slot="story-row" className="border-t align-top first:border-t-0 hover:bg-muted/40">
                      <td className="px-4 py-2.5 font-mono text-xs whitespace-nowrap">{story.id}</td>
                      <td className="max-w-80 px-3 py-2.5">
                        <span className="flex flex-wrap items-center gap-2">
                          <span className="font-medium">{story.title}</span>
                          <AgentBadge startedBy={story.startedBy} />
                        </span>
                        <span className="mt-0.5 block truncate font-mono text-xs text-muted-foreground" title={components}>
                          {components}
                        </span>
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        <span className="inline-flex items-center gap-1 font-mono text-xs text-muted-foreground">
                          <GitBranch aria-hidden="true" className="size-3.5 shrink-0" />
                          {featureBranchName(story.id)}
                        </span>
                      </td>
                      <td className="px-3 py-2.5 text-right tabular-nums">{story.changeList.length}</td>
                      <td className="px-3 py-2.5">
                        {stage === '—' ? (
                          <span className="text-muted-foreground">—</span>
                        ) : (
                          <StatusPill tone="info">{stage}</StatusPill>
                        )}
                      </td>
                      <td className="px-4 py-2 text-right">
                        <Button
                          variant="outline"
                          size="sm"
                          aria-expanded={committing === story.id}
                          aria-label={`Commit to ${story.id}`}
                          onClick={() => onToggleCommit(story.id)}
                        >
                          {committing === story.id ? 'Close' : 'Commit'}
                        </Button>
                      </td>
                    </tr>
                    {committing === story.id ? (
                      <tr>
                        <td colSpan={6} className="px-4 pb-3">
                          {renderCommit(story)}
                        </td>
                      </tr>
                    ) : null}
                  </Fragment>
                )
              })}
            </tbody>
          </table>
        </div>
      ) : null}
    </section>
  )
}

type CommitResponse = { committed: string[]; sha: string; branch: string; push: PushOutcome }

function CommitPanel({
  base,
  story,
  environments,
  onCommitted,
}: {
  base: string
  story: StoryRow
  environments: EnvironmentRow[]
  onCommitted: () => void
}) {
  const ids = useId()
  const [sourceKind, setSourceKind] = useState<'local' | 'org'>('local')
  const [envId, setEnvId] = useState('')
  const [selected, setSelected] = useState<string[]>([])
  const [message, setMessage] = useState('')
  const [formError, setFormError] = useState<{ field: 'message' | 'selection'; message: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<CommitFailureView | null>(null)
  const [result, setResult] = useState<CommitResponse | null>(null)

  const local = useSWR<LocalChangesResponse>(
    sourceKind === 'local' ? `${base}/changes` : null,
    fetcher('Could not load local changes.'),
  )
  const org = useSWR<OrgChangesResponse>(
    sourceKind === 'org' && envId ? `/api/environments/${encodeURIComponent(envId)}/changes` : null,
    fetcher('Could not load changes from the org.'),
  )

  const rows: { id: string; label: string; detail: string; selectable: boolean }[] =
    sourceKind === 'local'
      ? local.data && local.data.status === 'ok'
        ? (local.data.changes ?? []).map((c) => ({
            id: c.id,
            label: c.id,
            detail: `${c.class}${c.files.length ? ` · ${c.files.length} file${c.files.length === 1 ? '' : 's'}` : ''}`,
            selectable: isSelectableChange(c),
          }))
        : []
      : (org.data?.changes ?? []).map((c) => ({
          id: c.id,
          label: c.id,
          detail: c.kind,
          selectable: c.kind !== 'deleted',
        }))

  const loading = sourceKind === 'local' ? local.isLoading : org.isLoading
  const loadError = sourceKind === 'local' ? local.error : org.error
  const emptyNote =
    sourceKind === 'local' && local.data && local.data.status !== 'ok'
      ? (local.data.message ?? 'Local changes are not available for this project.')
      : null

  function toggle(id: string) {
    setSelected((current) => (current.includes(id) ? current.filter((x) => x !== id) : [...current, id]))
  }

  function changeSource(kind: 'local' | 'org') {
    setSourceKind(kind)
    setSelected([])
    setFailure(null)
    setResult(null)
  }

  async function commit() {
    // Drop ids that are no longer listed or selectable (after a refresh).
    const chosen = pruneSelection(selected, rows.map((r) => ({ id: r.id, class: r.selectable ? 'modified' : 'deleted' })))
    const checked = checkCommitForm(message, chosen)
    if (!checked.ok) return setFormError({ field: checked.field, message: checked.message })
    if (sourceKind === 'org' && !envId) return setFormError({ field: 'selection', message: 'Choose the environment to retrieve from.' })
    setFormError(null)
    setFailure(null)
    setResult(null)
    setBusy(true)
    try {
      const body = buildCommitBody(sourceKind === 'local' ? { kind: 'local' } : { kind: 'org', envId }, chosen, checked.message)
      const done = await requestStoryJson<CommitResponse>(
        `${base}/stories/${encodeURIComponent(story.id)}/commit`,
        { method: 'POST', body: JSON.stringify(body) },
        'Could not commit to the story.',
      )
      setResult(done)
      setSelected([])
      setMessage('')
      onCommitted()
      if (sourceKind === 'local') void local.mutate()
    } catch (caught) {
      setFailure(classifyCommitFailure(caught, 'Could not commit to the story.'))
    } finally {
      setBusy(false)
    }
  }

  async function saveIdentity(identity: { name: string; email: string }) {
    setBusy(true)
    try {
      await requestStoryJson(`${base}/git/identity`, { method: 'POST', body: JSON.stringify(identity) }, 'Could not save the Git identity.')
      setFailure(null)
    } catch (caught) {
      setFailure({ kind: 'other', message: errorMessage(caught, 'Could not save the Git identity.') })
      setBusy(false)
      return
    }
    setBusy(false)
    // Retry the commit once the identity is saved.
    await commit()
  }

  const push = result ? describePush(result.push) : null

  return (
    <div className="flex flex-col gap-3 rounded-lg border bg-muted/20 p-3" aria-label={`Commit to ${story.id}`}>
      <fieldset className="flex flex-wrap gap-4">
        <legend className="sr-only">Where the components come from</legend>
        <label className="flex items-center gap-1.5 text-sm">
          <input type="radio" name={`${ids}-source`} checked={sourceKind === 'local'} onChange={() => changeSource('local')} />
          Local changes
        </label>
        <label className="flex items-center gap-1.5 text-sm">
          <input type="radio" name={`${ids}-source`} checked={sourceKind === 'org'} onChange={() => changeSource('org')} />
          From an org
        </label>
      </fieldset>

      {sourceKind === 'org' ? (
        <div className="flex flex-col gap-1">
          <label htmlFor={`${ids}-env`} className="text-xs font-medium">
            Environment
          </label>
          <select
            id={`${ids}-env`}
            value={envId}
            onChange={(event) => {
              setEnvId(event.target.value)
              setSelected([])
            }}
            className={cn(INPUT_CLASS, 'max-w-xs')}
          >
            <option value="">Choose an environment</option>
            {environments.map((env) => (
              <option key={env.id} value={env.id}>
                {env.label}
              </option>
            ))}
          </select>
        </div>
      ) : null}

      {loadError ? (
        <p role="alert" className="text-sm text-destructive">
          {errorMessage(loadError, 'Could not load changes.')}
        </p>
      ) : null}
      {loading ? <p className="text-sm text-muted-foreground">Loading changes…</p> : null}
      {emptyNote ? <p className="text-sm text-muted-foreground">{emptyNote}</p> : null}
      {!loading && !loadError && !emptyNote && rows.length === 0 && (sourceKind === 'local' || envId) ? (
        <p className="text-sm text-muted-foreground">No changes to commit.</p>
      ) : null}
      {rows.length > 0 ? (
        <ul className="max-h-64 divide-y overflow-auto rounded-md border bg-background">
          {rows.map((row) => (
            <li key={row.id} className="flex items-center gap-2 px-3 py-1.5 text-sm">
              <input
                id={`${ids}-${row.id}`}
                type="checkbox"
                checked={selected.includes(row.id)}
                disabled={!row.selectable}
                onChange={() => toggle(row.id)}
              />
              <label htmlFor={`${ids}-${row.id}`} className={cn('flex-1 font-mono text-xs', !row.selectable && 'text-muted-foreground line-through')}>
                {row.label}
              </label>
              <span className="text-xs text-muted-foreground">
                {row.detail}
                {!row.selectable ? ' · cannot be committed' : ''}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      {formError?.field === 'selection' ? (
        <p role="alert" className="text-xs text-destructive">
          {formError.message}
        </p>
      ) : null}

      <div className="flex flex-col gap-1">
        <label htmlFor={`${ids}-message`} className="text-xs font-medium">
          Commit message
        </label>
        <input
          id={`${ids}-message`}
          value={message}
          aria-invalid={formError?.field === 'message' ? true : undefined}
          onChange={(event) => setMessage(event.target.value)}
          className={INPUT_CLASS}
        />
        {formError?.field === 'message' ? (
          <p role="alert" className="text-xs text-destructive">
            {formError.message}
          </p>
        ) : null}
      </div>

      <div>
        <Button size="sm" disabled={busy} onClick={commit}>
          {busy ? 'Committing…' : `Commit to ${story.id}`}
        </Button>
      </div>

      {failure ? <CommitFailure failure={failure} disabled={busy} onIdentity={saveIdentity} /> : null}
      {result && push ? (
        <div role="status" className="flex flex-col gap-1 text-sm">
          <p>
            Committed {result.committed.length} component{result.committed.length === 1 ? '' : 's'} to{' '}
            <span className="font-mono">{result.branch}</span> ({result.sha.slice(0, 7)}).
          </p>
          <p className={push.ok ? 'text-muted-foreground' : 'text-destructive'}>{push.text}</p>
        </div>
      ) : null}
    </div>
  )
}

/** Shows why a commit was refused: the identity prompt, a conflicting-file list, or a message (R19.7, R19.9, R24.2). */
export function CommitFailure({
  failure,
  disabled,
  onIdentity,
}: {
  failure: CommitFailureView
  disabled: boolean
  onIdentity: (identity: { name: string; email: string }) => void
}) {
  if (failure.kind === 'identity_required') return <IdentityForm message={failure.message} disabled={disabled} onSubmit={onIdentity} />
  return (
    <div role="alert" className="flex flex-col gap-1 text-sm text-destructive">
      <p>{failure.message}</p>
      {failure.kind === 'dirty_conflict' && failure.files.length > 0 ? (
        <ul className="list-disc pl-5 font-mono text-xs">
          {failure.files.map((file) => (
            <li key={file}>{file}</li>
          ))}
        </ul>
      ) : null}
      {failure.kind === 'deleted_selected' && failure.ids.length > 0 ? (
        <ul className="list-disc pl-5 font-mono text-xs">
          {failure.ids.map((id) => (
            <li key={id}>{id}</li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

/** Asks for the Git identity the commit needs, with inline validation (R24.2, R24.5). */
function IdentityForm({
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
  const errorId = useId()
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [error, setError] = useState<string | null>(null)

  function submit(event: FormEvent) {
    event.preventDefault()
    if (name.trim() === '') return setError('Enter your name.')
    if (email.split('@').length !== 2 || email.startsWith('@') || email.endsWith('@')) return setError('Enter a valid email address.')
    setError(null)
    onSubmit({ name: name.trim(), email: email.trim() })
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
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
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
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
          onChange={(event) => setEmail(event.target.value)}
          className={cn(INPUT_CLASS, 'max-w-56')}
        />
        <Button type="submit" size="sm" disabled={disabled}>
          Save and commit
        </Button>
      </div>
      {error ? (
        <p id={errorId} role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </form>
  )
}
