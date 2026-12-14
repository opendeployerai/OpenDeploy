'use client'

import Link from 'next/link'
import { useId, useState } from 'react'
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
  summarizeChanges,
  toggleId,
} from '@/lib/projects/project-detail-view'
import type { LocalChangesResult } from '@/lib/projects/local-changes'

export type { ProjectDetailResponse } from '@/components/project/project-detail-types'

const INPUT_CLASS =
  'h-8 w-full rounded-md border bg-background px-3 text-sm text-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/50'

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

function fetchJson<T>(fallback: string): (url: string) => Promise<T> {
  return (url) => requestJson<T>(url, {}, fallback)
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
export function RetrievePickerDialog({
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
