'use client'

import { useRouter } from 'next/navigation'
import { useId, useState } from 'react'
import useSWR from 'swr'
import { ComponentName } from '@/components/component-name'
import { SideBySideDiff } from '@/components/side-by-side-diff'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { StatusPill, type StatusTone } from '@/components/ui/status-pill'
import { useEnvironments } from '@/components/use-environments'
import {
  ALL_NAMESPACES_VALUE,
  namespaceFilterOptions,
  namespacesForFilterValue,
} from '@/lib/changes/namespace-view'
import { requestJson } from '@/lib/environments/settings-view'
import { sortByPosition, unavailableReason } from '@/lib/environments/pipeline'
import { describeGitFailure, requestGitJson } from '@/lib/projects/git-view'
import type { DiffLine } from '@/lib/line-diff'
import type { LocalChangesResult } from '@/lib/projects/local-changes'
import {
  deployableIds,
  diffSideLabels,
  fileDiffDisplay,
  filePathsOf,
  filterLocalChanges,
  groupLabel,
  groupLocalChanges,
  isUnrecognized,
  namespaceCounts,
  pruneSelectedIds,
  selectedChanges,
  storyIds,
  toLocalChangeRow,
  typeOptions,
  type DiffMode,
  type FileDiffView,
  type LocalChangeInput,
  type LocalChangeRow,
} from '@/lib/projects/local-changes-view'
import { CHANGE_CLASS_LABELS, describeBaseline, summarizeChanges, toggleId } from '@/lib/projects/project-detail-view'
import type { LocalChangeClass } from '@/lib/projects/snapshot'
import { classifyCommitFailure, describePush, requestStoryJson, type PushOutcome, type StoryRow } from '@/lib/projects/stories-view'
import { toSideBySideRows } from '@/lib/side-by-side'
import { cn } from '@/lib/utils'

const INPUT_CLASS =
  'h-8 w-full rounded-md border bg-background px-2 text-sm text-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/50'

const CHECKBOX_CLASS = 'size-4 rounded outline-none focus-visible:ring-3 focus-visible:ring-ring/50'

const KIND_TONE: Record<LocalChangeClass, StatusTone> = {
  added: 'success',
  modified: 'neutral',
  deleted: 'danger',
}

const ALL = 'all'

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

/** A Local_Change class as a status pill: added, modified, or deleted (R3.10). */
export function KindChip({ kind }: { kind: LocalChangeClass }) {
  return <StatusPill tone={KIND_TONE[kind]}>{CHANGE_CLASS_LABELS[kind]}</StatusPill>
}

type LocalChangesTabProps = {
  projectId: string
  versionControl: boolean
  result: LocalChangesResult | null
  isLoading: boolean
  error: string | null
  isRefreshing: boolean
  onRefresh: () => void
  onRetrieve: () => void
}

/**
 * The Local changes tab: grouped list, baseline line, filters, selection actions, and the
 * Source_Viewer split pane with side-by-side and inline diffs (R4.1 to R4.7, R6.3).
 */
export function LocalChangesTab({
  projectId,
  versionControl,
  result,
  isLoading,
  error,
  isRefreshing,
  onRefresh,
  onRetrieve,
}: LocalChangesTabProps) {
  const ids = useId()
  const [text, setText] = useState('')
  const [type, setType] = useState(ALL)
  const [kind, setKind] = useState<LocalChangeClass | typeof ALL>(ALL)
  const [namespace, setNamespace] = useState(ALL_NAMESPACES_VALUE)
  const [checked, setChecked] = useState<string[]>([])
  const [openId, setOpenId] = useState<string | null>(null)
  const [mode, setMode] = useState<DiffMode>('side_by_side')

  const rows: LocalChangeRow[] =
    result?.status === 'ok' ? (result.changes as LocalChangeInput[]).map(toLocalChangeRow) : []
  const visible = filterLocalChanges(rows, {
    text,
    types: type === ALL ? [] : [type],
    kinds: kind === ALL ? [] : [kind],
    namespaces: namespacesForFilterValue(namespace),
  })
  const groups = groupLocalChanges(visible)
  // A refresh may remove changes; drop them from the selection and the viewer.
  const selected = pruneSelectedIds(checked, rows)
  const selection = selectedChanges(rows, selected)
  const opened = rows.find((row) => row.id === openId) ?? null
  const namespaceOptions = namespaceFilterOptions(namespaceCounts(rows))
  const visibleIds = visible.map((row) => row.id)
  const allVisibleChecked = visibleIds.length > 0 && visibleIds.every((id) => selected.includes(id))

  return (
    <section aria-labelledby={`${ids}-heading`} data-slot="local-changes-tab" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id={`${ids}-heading`} className="text-sm font-semibold">
          Local changes
        </h2>
        <Button variant="outline" size="sm" disabled={isRefreshing} onClick={onRefresh}>
          {isRefreshing ? 'Refreshing…' : 'Refresh'}
        </Button>
      </div>

      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {isLoading && !result ? <p className="text-sm text-muted-foreground">Checking for local changes…</p> : null}
      {result?.status === 'no_baseline' ? (
        <div className="flex flex-col items-start gap-2 rounded-lg border p-4">
          <p className="text-sm">{result.message}</p>
          <Button size="sm" onClick={onRetrieve}>
            Retrieve from an environment
          </Button>
        </div>
      ) : null}
      {result && (result.status === 'unavailable' || result.status === 'not_found' || result.status === 'git_error') ? (
        <p role="alert" className="text-sm text-destructive">
          {result.message}
        </p>
      ) : null}

      {result?.status === 'ok' ? (
        <>
          <p data-slot="baseline" className="text-sm text-muted-foreground">
            {describeBaseline(result.baseline)}
          </p>
          <p className="text-sm" role="status">
            {summarizeChanges(rows)}
          </p>

          {rows.length > 0 ? (
            <>
              <div role="group" aria-label="Filter local changes" className="grid gap-2 sm:grid-cols-4">
                <label className="flex flex-col gap-1 text-xs font-medium">
                  Search
                  <input
                    type="search"
                    value={text}
                    placeholder="Name"
                    onChange={(event) => setText(event.target.value)}
                    className={INPUT_CLASS}
                  />
                </label>
                <label className="flex flex-col gap-1 text-xs font-medium">
                  Type
                  <select value={type} onChange={(event) => setType(event.target.value)} className={INPUT_CLASS}>
                    <option value={ALL}>All types</option>
                    {typeOptions(rows).map((t) => (
                      <option key={t} value={t}>
                        {groupLabel(t)}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="flex flex-col gap-1 text-xs font-medium">
                  Change
                  <select
                    value={kind}
                    onChange={(event) => setKind(event.target.value as LocalChangeClass | typeof ALL)}
                    className={INPUT_CLASS}
                  >
                    <option value={ALL}>All changes</option>
                    {(['added', 'modified', 'deleted'] as const).map((k) => (
                      <option key={k} value={k}>
                        {CHANGE_CLASS_LABELS[k]}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="flex flex-col gap-1 text-xs font-medium">
                  Namespace
                  <select value={namespace} onChange={(event) => setNamespace(event.target.value)} className={INPUT_CLASS}>
                    <option value={ALL_NAMESPACES_VALUE}>All namespaces</option>
                    {namespaceOptions.map((option) => (
                      <option key={option.value} value={option.value}>
                        {`${option.label} (${option.count})`}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              <SelectionActions
                projectId={projectId}
                versionControl={versionControl}
                selection={selection}
                onDone={() => {
                  setChecked([])
                  onRefresh()
                }}
                onRefresh={onRefresh}
              />

              <div className="flex flex-col gap-4 xl:grid xl:grid-cols-[minmax(0,26rem)_minmax(0,1fr)] xl:items-start">
                <div className="flex min-w-0 flex-col gap-2">
                  <div className="overflow-x-auto rounded-lg border">
                    <table data-slot="local-changes-table" className="w-full border-collapse text-sm">
                      <thead className="bg-muted/40 text-left text-xs text-muted-foreground">
                        <tr className="border-b">
                          <th scope="col" className="w-8 px-3 py-2">
                            <input
                              type="checkbox"
                              aria-label={`Select all shown (${visible.length})`}
                              checked={allVisibleChecked}
                              disabled={visibleIds.length === 0}
                              onChange={() =>
                                setChecked(
                                  allVisibleChecked
                                    ? selected.filter((id) => !visibleIds.includes(id))
                                    : [...new Set([...selected, ...visibleIds])],
                                )
                              }
                              className={CHECKBOX_CLASS}
                            />
                          </th>
                          <th scope="col" className="px-2 py-2 font-medium">
                            Type
                          </th>
                          <th scope="col" className="px-2 py-2 font-medium">
                            Name
                          </th>
                          <th scope="col" className="px-3 py-2 text-right font-medium">
                            Status
                          </th>
                        </tr>
                      </thead>
                      {visible.length === 0 ? (
                        <tbody>
                          <tr>
                            <td colSpan={4} className="px-3 py-3 text-sm text-muted-foreground">
                              No changes match the filters.
                            </td>
                          </tr>
                        </tbody>
                      ) : null}
                      {groups.map((group) => (
                        <tbody key={group.type} className="border-b last:border-b-0">
                          <tr>
                            <th
                              scope="colgroup"
                              colSpan={4}
                              className="bg-muted/20 px-3 py-1.5 text-left text-xs font-semibold text-muted-foreground"
                            >
                              {groupLabel(group.type)} ({group.changes.length})
                            </th>
                          </tr>
                          {group.changes.map((change) => (
                            <tr
                              key={change.id}
                              data-slot="local-change"
                              className={cn('border-t hover:bg-muted/40', openId === change.id && 'bg-muted/60')}
                            >
                              <td className="px-3 py-2 align-middle">
                                <input
                                  type="checkbox"
                                  aria-label={`Select ${change.fullName}`}
                                  checked={selected.includes(change.id)}
                                  onChange={() => setChecked(toggleId(selected, change.id))}
                                  className={CHECKBOX_CLASS}
                                />
                              </td>
                              <td className="max-w-28 truncate px-2 py-2 align-middle text-xs text-muted-foreground" title={change.type}>
                                {groupLabel(change.type)}
                              </td>
                              <td className="max-w-0 px-2 py-2 align-middle">
                                <button
                                  type="button"
                                  aria-pressed={openId === change.id}
                                  onClick={() => setOpenId(change.id)}
                                  className="flex w-full min-w-0 items-center rounded-sm text-left text-sm outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
                                >
                                  {isUnrecognized(change) ? (
                                    <span className="min-w-0 truncate font-mono text-xs" title={change.fullName}>
                                      {change.files[0]?.path ?? change.fullName}
                                    </span>
                                  ) : (
                                    <ComponentName
                                      displayName={change.displayName}
                                      namespace={change.namespace}
                                      fullName={change.fullName}
                                      nameClassName="font-medium"
                                    />
                                  )}
                                </button>
                              </td>
                              <td className="px-3 py-2 text-right align-middle">
                                <KindChip kind={change.class} />
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      ))}
                    </table>
                  </div>
                </div>

                <SourceViewer
                  projectId={projectId}
                  change={opened}
                  mode={mode}
                  onModeChange={setMode}
                  onRetrieve={onRetrieve}
                />
              </div>
            </>
          ) : null}
        </>
      ) : null}
    </section>
  )
}

// --- Actions bar ---------------------------------------------------------------

function SelectionActions({
  projectId,
  versionControl,
  selection,
  onDone,
  onRefresh,
}: {
  projectId: string
  versionControl: boolean
  selection: LocalChangeRow[]
  onDone: () => void
  onRefresh: () => void
}) {
  const ids = useId()
  const base = `/api/projects/${encodeURIComponent(projectId)}`
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [storyId, setStoryId] = useState('')
  const [notice, setNotice] = useState<{ text: string; ok: boolean } | null>(null)
  const [deploying, setDeploying] = useState(false)

  const stories = useSWR<{ stories: StoryRow[] }>(versionControl ? `${base}/stories` : null, (url: string) =>
    requestStoryJson<{ stories: StoryRow[] }>(url, {}, 'Could not load the user stories.'),
  )
  const storyList = stories.data?.stories ?? []
  const chosenStory = storyList.some((s) => s.id === storyId) ? storyId : (storyList[0]?.id ?? '')

  const paths = filePathsOf(selection)
  const forDeploy = deployableIds(selection)
  const forStory = storyIds(selection)
  const count = selection.length

  async function run(action: () => Promise<string>, fallback: string, done: boolean) {
    setBusy(true)
    setNotice(null)
    try {
      const text = await action()
      setNotice({ text, ok: true })
      if (done) onDone()
      else onRefresh()
    } catch (caught) {
      setNotice({ text: describeGitFailure(caught, fallback).message, ok: false })
    } finally {
      setBusy(false)
    }
  }

  const stage = (op: 'stage' | 'unstage') =>
    run(
      async () => {
        await requestGitJson(`${base}/git/stage`, { method: 'POST', body: JSON.stringify({ op, paths }) }, `Could not ${op} the files.`)
        return op === 'stage' ? `Staged ${paths.length} files.` : `Unstaged ${paths.length} files.`
      },
      `Could not ${op} the files.`,
      false,
    )

  const commit = () => {
    if (message.trim() === '') {
      setNotice({ text: 'Enter a commit message.', ok: false })
      return
    }
    return run(
      async () => {
        await requestGitJson(
          `${base}/git/commit`,
          { method: 'POST', body: JSON.stringify({ message: message.trim() }) },
          'Could not commit.',
        )
        setMessage('')
        return 'Committed the staged files.'
      },
      'Could not commit.',
      true,
    )
  }

  async function addToStory() {
    if (message.trim() === '') {
      setNotice({ text: 'Enter a commit message.', ok: false })
      return
    }
    if (forStory.length === 0) {
      setNotice({ text: 'Select at least one component that is not deleted.', ok: false })
      return
    }
    setBusy(true)
    setNotice(null)
    try {
      const response = await requestStoryJson<{ push: PushOutcome; branch: string }>(
        `${base}/stories/${encodeURIComponent(chosenStory)}/commit`,
        { method: 'POST', body: JSON.stringify({ source: 'local', componentIds: forStory, message: message.trim() }) },
        'Could not add the components to the user story.',
      )
      const push = describePush(response.push)
      setMessage('')
      setNotice({ text: `Committed to ${response.branch}. ${push.text}`, ok: push.ok })
      onDone()
    } catch (caught) {
      setNotice({ text: classifyCommitFailure(caught, 'Could not add the components to the user story.').message, ok: false })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      role="toolbar"
      aria-label="Selected local changes"
      data-slot="local-changes-actions"
      className="flex flex-col gap-2 rounded-lg border bg-muted/30 p-3"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm">{count === 1 ? '1 component selected' : `${count} components selected`}</span>
        {versionControl ? (
          <>
            <Button size="sm" variant="outline" disabled={busy || paths.length === 0} onClick={() => stage('stage')}>
              Stage
            </Button>
            <Button size="sm" variant="outline" disabled={busy || paths.length === 0} onClick={() => stage('unstage')}>
              Unstage
            </Button>
          </>
        ) : null}
        <Button size="sm" disabled={busy || forDeploy.length === 0} onClick={() => setDeploying(true)}>
          Deploy selected
        </Button>
      </div>

      {versionControl ? (
        <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
          <label htmlFor={`${ids}-message`} className="flex flex-1 flex-col gap-1 text-xs font-medium">
            Commit message
            <input
              id={`${ids}-message`}
              value={message}
              onChange={(event) => setMessage(event.target.value)}
              className={INPUT_CLASS}
            />
          </label>
          <Button size="sm" variant="outline" disabled={busy} onClick={commit}>
            Commit staged
          </Button>
          <label className="flex flex-col gap-1 text-xs font-medium sm:w-48">
            User story
            <select
              value={chosenStory}
              disabled={storyList.length === 0}
              onChange={(event) => setStoryId(event.target.value)}
              className={INPUT_CLASS}
            >
              {storyList.length === 0 ? <option value="">No user stories</option> : null}
              {storyList.map((story) => (
                <option key={story.id} value={story.id}>
                  {`${story.id} ${story.title}`}
                </option>
              ))}
            </select>
          </label>
          <Button size="sm" variant="outline" disabled={busy || chosenStory === '' || count === 0} onClick={addToStory}>
            Add to user story
          </Button>
        </div>
      ) : null}

      {notice ? (
        <p role={notice.ok ? 'status' : 'alert'} className={cn('text-sm', notice.ok ? 'text-muted-foreground' : 'text-destructive')}>
          {notice.text}
        </p>
      ) : null}

      <DeploySelectedDialog projectId={projectId} changeIds={forDeploy} open={deploying} onOpenChange={setDeploying} />
    </div>
  )
}

/** Starts a deployment from the project with the selected components (R4.6). */
function DeploySelectedDialog({
  projectId,
  changeIds,
  open,
  onOpenChange,
}: {
  projectId: string
  changeIds: string[]
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const router = useRouter()
  const ids = useId()
  const { environments, error: environmentsError } = useEnvironments()
  const [chosen, setChosen] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)

  const usable = sortByPosition(environments ?? []).filter((e) => unavailableReason(e.availability) === null)
  const target = usable.some((e) => e.id === chosen) ? chosen : (usable[usable.length - 1]?.id ?? null)
  const targetLabel = usable.find((e) => e.id === target)?.label ?? ''
  const defaultName = target ? `Project to ${targetLabel}` : 'New deployment'

  async function start() {
    if (!target) return
    setSubmitting(true)
    setError(null)
    try {
      const created = await requestJson<{ deployment: { id: string } }>(
        '/api/deployments',
        {
          method: 'POST',
          body: JSON.stringify({ name: name.trim() || defaultName, targetEnvId: target, source: { kind: 'project', projectId } }),
        },
        'Could not create the deployment.',
      )
      const deploymentId = created.deployment.id
      try {
        await requestJson(
          `/api/deployments/${encodeURIComponent(deploymentId)}/selection`,
          { method: 'PUT', body: JSON.stringify({ changeIds }) },
          'Could not save the selection.',
        )
      } catch {
        // The draft exists; the selection can be made on its page.
      }
      onOpenChange(false)
      router.push(`/deployments/${encodeURIComponent(deploymentId)}`)
    } catch (caught) {
      setError(errorMessage(caught, 'Could not create the deployment.'))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Deploy selected changes</DialogTitle>
          <DialogDescription>
            {changeIds.length === 1
              ? 'Deploy 1 component from the project files to an environment.'
              : `Deploy ${changeIds.length} components from the project files to an environment.`}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3">
          {environmentsError ? (
            <p role="alert" className="text-sm text-destructive">
              Could not load environments. {environmentsError}
            </p>
          ) : null}
          {environments && usable.length === 0 ? (
            <p className="text-sm text-muted-foreground">No authorized environments are available.</p>
          ) : null}
          {usable.length > 0 ? (
            <>
              <label htmlFor={`${ids}-target`} className="flex flex-col gap-1 text-xs font-medium">
                Target environment
                <select
                  id={`${ids}-target`}
                  value={target ?? ''}
                  onChange={(event) => setChosen(event.target.value)}
                  className={INPUT_CLASS}
                >
                  {usable.map((environment) => (
                    <option key={environment.id} value={environment.id}>
                      {environment.label}
                    </option>
                  ))}
                </select>
              </label>
              <label htmlFor={`${ids}-name`} className="flex flex-col gap-1 text-xs font-medium">
                Deployment name
                <input
                  id={`${ids}-name`}
                  value={name}
                  maxLength={80}
                  placeholder={defaultName}
                  onChange={(event) => setName(event.target.value)}
                  className={INPUT_CLASS}
                />
              </label>
            </>
          ) : null}
          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <DialogClose render={<Button type="button" variant="outline" />}>Cancel</DialogClose>
            <Button type="button" disabled={submitting || !target || changeIds.length === 0} onClick={start}>
              {submitting ? 'Creating…' : 'Review deployment'}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}

// --- Source_Viewer -------------------------------------------------------------

function SourceViewer({
  projectId,
  change,
  mode,
  onModeChange,
  onRetrieve,
}: {
  projectId: string
  change: LocalChangeRow | null
  mode: DiffMode
  onModeChange: (mode: DiffMode) => void
  onRetrieve: () => void
}) {
  if (!change) {
    return (
      <div data-slot="source-viewer" className="rounded-lg border p-4 text-sm text-muted-foreground">
        Select a change to see its files and differences.
      </div>
    )
  }
  return (
    <div data-slot="source-viewer" className="flex min-w-0 flex-col gap-3 rounded-lg border p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="text-xs text-muted-foreground">{groupLabel(change.type)}</span>
          <ComponentName
            displayName={change.displayName}
            namespace={change.namespace}
            fullName={change.fullName}
            nameClassName="text-sm font-semibold"
          />
          <KindChip kind={change.class} />
        </div>
        <div role="group" aria-label="Diff layout" className="flex gap-1">
          <Button
            size="sm"
            variant={mode === 'side_by_side' ? 'secondary' : 'ghost'}
            aria-pressed={mode === 'side_by_side'}
            onClick={() => onModeChange('side_by_side')}
          >
            Side by side
          </Button>
          <Button
            size="sm"
            variant={mode === 'inline' ? 'secondary' : 'ghost'}
            aria-pressed={mode === 'inline'}
            onClick={() => onModeChange('inline')}
          >
            Inline
          </Button>
        </div>
      </div>
      {change.files.map((file) => (
        <FileDiffPanel key={file.path} projectId={projectId} path={file.path} kind={file.class} mode={mode} onRetrieve={onRetrieve} />
      ))}
    </div>
  )
}

class DiffRequestError extends Error {
  constructor(
    message: string,
    readonly code: string | null,
  ) {
    super(message)
  }
}

async function fetchDiff(url: string): Promise<FileDiffView> {
  const response = await fetch(url)
  const body: unknown = await response.json().catch(() => null)
  if (!response.ok) {
    const record = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {}
    const message = typeof record.error === 'string' && record.error !== '' ? record.error : 'Could not load the differences.'
    throw new DiffRequestError(message, typeof record.code === 'string' ? record.code : null)
  }
  return body as FileDiffView
}

/** One file's differences from the baseline; also used by the Files tab's Source_Viewer (R5.7). */
export function FileDiffPanel({
  projectId,
  path,
  kind,
  mode,
  onRetrieve,
}: {
  projectId: string
  path: string
  kind: LocalChangeClass
  mode: DiffMode
  onRetrieve: () => void
}) {
  const url = `/api/projects/${encodeURIComponent(projectId)}/files/diff?path=${encodeURIComponent(path)}`
  const diff = useSWR<FileDiffView>(url, fetchDiff)

  let body
  if (diff.error) {
    const noBaseline = diff.error instanceof DiffRequestError && diff.error.code === 'no_baseline'
    body = (
      <div className="flex flex-col items-start gap-2 p-3">
        <p role="alert" className="text-sm text-destructive">
          {errorMessage(diff.error, 'Could not load the differences.')}
        </p>
        {noBaseline ? (
          <Button size="sm" onClick={onRetrieve}>
            Retrieve from an environment
          </Button>
        ) : null}
      </div>
    )
  } else if (!diff.data) {
    body = <p className="p-3 text-sm text-muted-foreground">Loading differences…</p>
  } else {
    const labels = diffSideLabels(diff.data.baseline)
    const display = fileDiffDisplay(diff.data)
    if (display.kind === 'notice') {
      body = (
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 p-3 text-sm">
          <dt className="text-muted-foreground">{labels.before}</dt>
          <dd>{display.before || 'Shown as text.'}</dd>
          <dt className="text-muted-foreground">{labels.after}</dt>
          <dd>{display.after || 'Shown as text.'}</dd>
        </dl>
      )
    } else if (mode === 'side_by_side') {
      body = <SideBySideDiff rows={toSideBySideRows(display.lines)} leftLabel={labels.before} rightLabel={labels.after} />
    } else {
      body = <InlineDiff lines={display.lines} />
    }
  }

  return (
    <div data-slot="file-diff" className="flex flex-col gap-1">
      <div className="flex items-center justify-between gap-2">
        <span className="min-w-0 truncate font-mono text-xs" title={path}>
          {path}
        </span>
        <KindChip kind={kind} />
      </div>
      {body}
    </div>
  )
}

/** The inline layout: every line once, with removed and added lines marked. */
function InlineDiff({ lines }: { lines: DiffLine[] }) {
  return (
    <pre className="overflow-x-auto rounded-md border py-2 font-mono text-xs leading-relaxed">
      {lines.map((line, index) => (
        <span
          key={index}
          className={cn(
            'block px-3 whitespace-pre',
            line.kind === 'same' && 'text-muted-foreground',
            line.kind === 'added' && 'bg-success/10 text-foreground',
            line.kind === 'removed' && 'bg-destructive/10 text-foreground',
          )}
        >
          {line.kind === 'added' ? '+' : line.kind === 'removed' ? '-' : ' '} {line.text || ' '}
        </span>
      ))}
    </pre>
  )
}
