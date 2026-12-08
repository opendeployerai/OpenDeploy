'use client'

import Link from 'next/link'
import { useEffect, useId, useState, type ReactNode } from 'react'
import useSWR from 'swr'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { useEnvironments } from '@/components/use-environments'
import type { ChangeListingResponse } from '@/lib/changes/selection-view'
import { isSelectable } from '@/lib/changes/selection-view'
import { requestJson } from '@/lib/environments/settings-view'
import { unavailableReason } from '@/lib/environments/pipeline'
import {
  buildRetrieveBody,
  changeHeading,
  CHANGE_CLASS_LABELS,
  describeBaseline,
  filterChanges,
  formatTimestamp,
  RETRIEVE_POLL_INTERVAL_MS,
  RETRIEVE_POLL_TIMEOUT_MS,
  retrieveFinished,
  summarizeChanges,
  toggleId,
} from '@/lib/projects/project-detail-view'
import { availabilityBadge, versionControlBadge } from '@/lib/projects/projects-view'
import type { LocalChangesResult } from '@/lib/projects/local-changes'
import type { LocalProjectView } from '@/lib/projects/registry'
import { cn } from '@/lib/utils'

const PROJECTS_PATH = '/projects'
const INPUT_CLASS =
  'h-8 w-full rounded-md border bg-background px-3 text-sm text-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/50'

export type ProjectDetailResponse = {
  project: LocalProjectView
  packageDirectories: { path: string; default: boolean }[]
  lastRetrieve: {
    sourceEnvId: string
    sourceLabel: string
    componentIds: string[]
    fileCount: number
    finishedAt: string
  } | null
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

function fetchJson<T>(fallback: string): (url: string) => Promise<T> {
  return (url) => requestJson<T>(url, {}, fallback)
}

export type ProjectDetailScreenProps = {
  projectId: string
  /**
   * Mount point for the Git panel (task 18.3). Render it only when Version_Control is on;
   * it receives nothing from this screen except its place in the layout.
   */
  gitPanel?: ReactNode
  /**
   * Mount point for links to the project's other screens (stories, pipeline; tasks 18.5 to 18.7).
   */
  projectLinks?: ReactNode
}

export function ProjectDetailScreen({ projectId, gitPanel, projectLinks }: ProjectDetailScreenProps) {
  const base = `/api/projects/${encodeURIComponent(projectId)}`
  const [retrieving, setRetrieving] = useState<{ before: string | null; startedAt: number } | null>(null)
  const [picking, setPicking] = useState(false)

  const [lastSeen, setLastSeen] = useState<string | null>(null)
  const isRetrieving = retrieving !== null && !retrieveFinished(retrieving.before, lastSeen)

  const detail = useSWR<ProjectDetailResponse>(base, fetchJson('Could not load the project.'), {
    refreshInterval: isRetrieving ? RETRIEVE_POLL_INTERVAL_MS : 0,
  })
  const project = detail.data?.project ?? null
  const available = project ? availabilityBadge(project.availability).available : false
  const changes = useSWR<LocalChangesResult>(
    project && available ? `${base}/changes` : null,
    fetchJson('Could not compute the local changes.'),
    { refreshInterval: isRetrieving ? RETRIEVE_POLL_INTERVAL_MS : 0 },
  )

  const lastFinishedAt = detail.data?.lastRetrieve?.finishedAt ?? null
  if (lastFinishedAt !== lastSeen) setLastSeen(lastFinishedAt)
  // A failed retrieve never records a snapshot, so stop waiting after a while.
  useEffect(() => {
    if (!retrieving) return
    const timer = setTimeout(() => setRetrieving(null), RETRIEVE_POLL_TIMEOUT_MS)
    return () => clearTimeout(timer)
  }, [retrieving])

  const badge = project ? availabilityBadge(project.availability) : null

  return (
    <div className="flex min-h-screen flex-col">
      <header className="border-b">
        <div className="mx-auto flex w-full max-w-5xl flex-col gap-3 px-6 py-6 md:px-10">
          <Link
            href={PROJECTS_PATH}
            className="w-fit text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
          >
            ← All projects
          </Link>
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div className="flex min-w-0 flex-col gap-1">
              <h1 className="truncate text-xl font-semibold tracking-tight">{project?.label ?? 'Project'}</h1>
              {project ? (
                <p className="truncate font-mono text-xs text-muted-foreground" title={project.root}>
                  {project.root}
                </p>
              ) : null}
            </div>
            {project && badge ? (
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className={cn('font-medium', badge.available ? 'text-muted-foreground' : 'text-destructive')}>
                  {badge.text}
                </span>
                <span className="rounded-md border px-2 py-0.5 text-muted-foreground">
                  {versionControlBadge(project.versionControl)}
                </span>
              </div>
            ) : null}
          </div>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-8 px-6 py-8 md:px-10">
        {detail.error ? (
          <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm text-destructive">
            {errorMessage(detail.error, 'Could not load the project.')}
          </p>
        ) : null}
        {detail.isLoading && !detail.data ? <p className="text-sm text-muted-foreground">Loading project…</p> : null}
        {badge?.hint ? (
          <p className="text-sm text-destructive">
            {badge.hint} Its files are not touched. Restore the folder or remove the project.
          </p>
        ) : null}

        {detail.data ? (
          <>
            <PackageDirectories directories={detail.data.packageDirectories} />
            <LastRetrieve
              lastRetrieve={detail.data.lastRetrieve}
              canRetrieve={available}
              isRetrieving={isRetrieving}
              onRetrieve={() => setPicking(true)}
            />
            {available ? (
              <LocalChangesSection
                result={changes.data ?? null}
                isLoading={changes.isLoading}
                error={changes.error ? errorMessage(changes.error, 'Could not compute the local changes.') : null}
                isRefreshing={changes.isValidating}
                onRefresh={() => changes.mutate()}
                onRetrieve={() => setPicking(true)}
              />
            ) : null}

            {/* Slot for task 18.3: the Git panel. Callers pass it only when Version_Control is on. */}
            {project?.versionControl && gitPanel ? (
              <section aria-label="Git" data-slot="git-panel">
                {gitPanel}
              </section>
            ) : null}

            {/* Slot for tasks 18.5 to 18.7: links to stories, pipeline, and board. */}
            {projectLinks ? (
              <nav aria-label="Project tools" data-slot="project-links" className="flex flex-wrap gap-3 text-sm">
                {projectLinks}
              </nav>
            ) : null}
          </>
        ) : null}
      </main>

      <RetrievePickerDialog
        projectId={projectId}
        open={picking}
        onOpenChange={setPicking}
        onStarted={() => {
          setRetrieving({ before: lastFinishedAt, startedAt: Date.now() })
          void detail.mutate()
        }}
      />
    </div>
  )
}

function PackageDirectories({ directories }: { directories: readonly { path: string; default: boolean }[] }) {
  return (
    <section aria-labelledby="package-dirs-heading" className="flex flex-col gap-2">
      <h2 id="package-dirs-heading" className="text-sm font-semibold">
        Package directories
      </h2>
      {directories.length === 0 ? (
        <p className="text-sm text-muted-foreground">No package directories are available.</p>
      ) : (
        <ul className="divide-y rounded-lg border">
          {directories.map((directory) => (
            <li key={directory.path} className="flex items-center justify-between gap-3 px-4 py-2">
              <span className="truncate font-mono text-xs">{directory.path}</span>
              {directory.default ? <span className="shrink-0 text-xs text-muted-foreground">Default</span> : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function LastRetrieve({
  lastRetrieve,
  canRetrieve,
  isRetrieving,
  onRetrieve,
}: {
  lastRetrieve: ProjectDetailResponse['lastRetrieve']
  canRetrieve: boolean
  isRetrieving: boolean
  onRetrieve: () => void
}) {
  return (
    <section aria-labelledby="last-retrieve-heading" className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="last-retrieve-heading" className="text-sm font-semibold">
          Last retrieve
        </h2>
        <Button size="sm" disabled={!canRetrieve || isRetrieving} onClick={onRetrieve}>
          {isRetrieving ? 'Retrieving…' : 'Retrieve'}
        </Button>
      </div>
      {lastRetrieve ? (
        <p className="text-sm text-muted-foreground">
          From {lastRetrieve.sourceLabel} on {formatTimestamp(lastRetrieve.finishedAt)}.{' '}
          {lastRetrieve.componentIds.length} {lastRetrieve.componentIds.length === 1 ? 'component' : 'components'},{' '}
          {lastRetrieve.fileCount} {lastRetrieve.fileCount === 1 ? 'file' : 'files'}.
        </p>
      ) : (
        <p className="text-sm text-muted-foreground">Nothing has been retrieved into this project yet.</p>
      )}
      {isRetrieving ? (
        <p role="status" className="text-sm text-muted-foreground">
          Retrieve started. This page updates when it finishes.
        </p>
      ) : null}
    </section>
  )
}

/** The Local_Changes list: grouped by component, per-file classes, refresh, and the no-baseline state (R4.1, R4.3 to R4.5). */
export function LocalChangesSection({
  result,
  isLoading,
  error,
  isRefreshing,
  onRefresh,
  onRetrieve,
}: {
  result: LocalChangesResult | null
  isLoading: boolean
  error: string | null
  isRefreshing: boolean
  onRefresh: () => void
  onRetrieve: () => void
}) {
  return (
    <section aria-labelledby="local-changes-heading" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="local-changes-heading" className="text-sm font-semibold">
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
          <p className="text-sm text-muted-foreground">{describeBaseline(result.baseline)}</p>
          <p className="text-sm" role="status">
            {summarizeChanges(result.changes)}
          </p>
          {result.changes.length > 0 ? (
            <ul className="divide-y rounded-lg border">
              {result.changes.map((change) => (
                <li key={change.id} className="flex flex-col gap-1 px-4 py-3">
                  <div className="flex items-center justify-between gap-3">
                    <span className="truncate text-sm font-medium">{changeHeading(change)}</span>
                    <span className="shrink-0 text-xs text-muted-foreground">{CHANGE_CLASS_LABELS[change.class]}</span>
                  </div>
                  <ul className="flex flex-col gap-0.5">
                    {change.files.map((file) => (
                      <li key={file.path} className="flex items-center justify-between gap-3 text-xs">
                        <span className="truncate font-mono text-muted-foreground" title={file.path}>
                          {file.path}
                        </span>
                        <span className="shrink-0">{CHANGE_CLASS_LABELS[file.class]}</span>
                      </li>
                    ))}
                  </ul>
                </li>
              ))}
            </ul>
          ) : null}
        </>
      ) : null}
    </section>
  )
}

/** Choose a source Environment, pick its Changes, and start a Project_Retrieve (R3.1). */
function RetrievePickerDialog({
  projectId,
  open,
  onOpenChange,
  onStarted,
}: {
  projectId: string
  open: boolean
  onOpenChange: (open: boolean) => void
  onStarted: () => void
}) {
  const ids = useId()
  const { environments, error: environmentsError } = useEnvironments()
  const [chosenEnv, setChosenEnv] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)
  const [isStarting, setIsStarting] = useState(false)

  const usable = (environments ?? []).filter((environment) => unavailableReason(environment.availability) === null)
  const sourceEnvId = chosenEnv ?? usable[0]?.id ?? null

  const listingKey =
    open && sourceEnvId
      ? `/api/projects/${encodeURIComponent(projectId)}/retrieve/changes?sourceEnvId=${encodeURIComponent(sourceEnvId)}`
      : null
  const listing = useSWR<ChangeListingResponse>(listingKey, fetchJson('Could not list the changes in the source environment.'))
  const visible = filterChanges(listing.data?.changes ?? [], query)

  async function start() {
    const checked = buildRetrieveBody(sourceEnvId, selected)
    if (!checked.ok) {
      setError(checked.message)
      return
    }
    setError(null)
    setIsStarting(true)
    try {
      await requestJson(
        `/api/projects/${encodeURIComponent(projectId)}/retrieve`,
        { method: 'POST', body: JSON.stringify(checked.body) },
        'Could not start the retrieve.',
      )
      setSelected([])
      setQuery('')
      onOpenChange(false)
      onStarted()
    } catch (caught) {
      setError(errorMessage(caught, 'Could not start the retrieve.'))
    } finally {
      setIsStarting(false)
    }
  }

  const envId = `${ids}-env`
  const searchId = `${ids}-search`

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Retrieve changes</DialogTitle>
          <DialogDescription>
            Choose an environment and the changes to retrieve into this project. Only those components&apos; files are
            written.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3">
          {environmentsError ? (
            <p role="alert" className="text-sm text-destructive">
              Could not load environments. {environmentsError}
            </p>
          ) : null}
          {environments && usable.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No authorized environments are available.{' '}
              <Link href="/settings/environments" className="underline underline-offset-4">
                Set up environments
              </Link>
            </p>
          ) : null}
          {usable.length > 0 ? (
            <div className="flex flex-col gap-1">
              <label htmlFor={envId} className="text-xs font-medium">
                Source environment
              </label>
              <select
                id={envId}
                value={sourceEnvId ?? ''}
                onChange={(event) => {
                  setChosenEnv(event.target.value)
                  setSelected([])
                }}
                className={INPUT_CLASS}
              >
                {usable.map((environment) => (
                  <option key={environment.id} value={environment.id}>
                    {environment.label}
                  </option>
                ))}
              </select>
            </div>
          ) : null}

          {sourceEnvId ? (
            <div className="flex flex-col gap-2">
              <label htmlFor={searchId} className="text-xs font-medium">
                Filter changes
              </label>
              <input id={searchId} value={query} onChange={(event) => setQuery(event.target.value)} className={INPUT_CLASS} />
              {listing.error ? (
                <p role="alert" className="text-sm text-destructive">
                  {errorMessage(listing.error, 'Could not list the changes in the source environment.')}
                </p>
              ) : null}
              {listing.isLoading ? <p className="text-sm text-muted-foreground">Loading changes…</p> : null}
              {listing.data && visible.length === 0 ? (
                <p className="text-sm text-muted-foreground">No changes found.</p>
              ) : null}
              {visible.length > 0 ? (
                <ul className="max-h-64 divide-y overflow-y-auto rounded-lg border">
                  {visible.map((change) => (
                    <li key={change.id}>
                      <label className="flex items-center gap-2 px-3 py-1.5 text-sm">
                        <input
                          type="checkbox"
                          checked={selected.includes(change.id)}
                          disabled={!isSelectable(change)}
                          onChange={() => setSelected((current) => toggleId(current, change.id))}
                        />
                        <span className="min-w-0 flex-1 truncate">
                          {change.type}: {change.name}
                        </span>
                        {!isSelectable(change) ? <span className="text-xs text-muted-foreground">Deleted</span> : null}
                      </label>
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}

          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <DialogClose render={<Button type="button" variant="outline" />}>Cancel</DialogClose>
            <Button type="button" disabled={isStarting || !sourceEnvId} onClick={start}>
              {isStarting ? 'Starting…' : `Retrieve ${selected.length > 0 ? `(${selected.length})` : ''}`.trim()}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
