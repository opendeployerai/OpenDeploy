'use client'

import Link from 'next/link'
import { useEffect, useId, useRef, useState } from 'react'
import useSWR from 'swr'
import { Search } from 'lucide-react'
import { OrgDetailStatus } from '@/components/org-detail-status'
import { ErrorNotice } from '@/components/orgs/shared'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { StatusPill } from '@/components/ui/status-pill'
import { useEnvironments } from '@/components/use-environments'
import { useOrgDetailStatus } from '@/components/use-org-detail'
import { LISTING_ERROR_FALLBACK, type ChangeListingResponse } from '@/lib/changes/selection-view'
import { unavailableReason } from '@/lib/environments/pipeline'
import { requestJson } from '@/lib/environments/settings-view'
import { buildRetrieveBody } from '@/lib/projects/project-detail-view'
import type { ProjectRetrieveJob } from '@/lib/projects/retrieve'
import { toRetrieveJobView, type RetrieveJobView } from '@/lib/projects/retrieve-job-view'
import {
  changeTypes,
  clearVisible,
  headerState,
  selectVisible,
  toggleChange,
  toPickerChange,
  visibleChanges,
} from '@/lib/projects/retrieve-selection'
import { cn } from '@/lib/utils'

/** The Environment and Changes a retried retrieve starts from (R1.8). */
export type RetrieveInitial = { sourceEnvId: string; changeIds: string[] }

/** The Retry selection for a failed job; `null` when it did not retrieve by Change. */
export function retryInitial(job: RetrieveJobView): RetrieveInitial | null {
  if (job.selection.kind !== 'changes') return null
  return { sourceEnvId: job.sourceEnvId, changeIds: [...job.selection.changeIds] }
}

const START_ERROR = 'Could not start the retrieve.'

const INPUT_CLASS =
  'h-8 w-full rounded-md border bg-background px-3 text-sm text-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/50'

const CHECKBOX_CLASS =
  'size-4 rounded border accent-primary outline-none focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50'

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

function fetchListing(url: string): Promise<ChangeListingResponse> {
  return requestJson<ChangeListingResponse>(url, {}, LISTING_ERROR_FALLBACK)
}

function formatModified(value: string | null): string {
  if (value === null) return '—'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString()
}

/** A checkbox whose `indeterminate` state follows `state === 'some'`. */
function HeaderCheckbox({
  state,
  disabled,
  onChange,
}: {
  state: 'none' | 'some' | 'all'
  disabled: boolean
  onChange: (checked: boolean) => void
}) {
  const ref = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = state === 'some'
  }, [state])
  return (
    <input
      ref={ref}
      type="checkbox"
      aria-label="Select all shown changes"
      className={CHECKBOX_CLASS}
      checked={state === 'all'}
      disabled={disabled}
      onChange={(event) => onChange(event.target.checked)}
    />
  )
}

/**
 * The Retrieve_Panel: a side sheet where the Local_User chooses a source
 * Environment and the Changes to retrieve into the project (R2). On a refusal
 * the sheet stays open with the selection (R2.14); once the job starts it
 * closes and `onStarted` gets the job (R2.15). `initial` seeds the
 * Environment and selection for Retry (R1.8).
 */
export function RetrievePanel({
  projectId,
  open,
  onOpenChange,
  initial,
  onStarted,
}: {
  projectId: string
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The Environment and Changes to select when the panel opens, for Retry (R1.8). */
  initial?: RetrieveInitial
  /** Gets the started Retrieve_Job, mapped to the fields the browser reads. */
  onStarted: (job: RetrieveJobView) => void
}) {
  const ids = useId()
  const { environments, error: environmentsError } = useEnvironments()
  const [chosenEnv, setChosenEnv] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [typeFilter, setTypeFilter] = useState<string | null>(null)
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set())
  const [error, setError] = useState<string | null>(null)
  const [isStarting, setIsStarting] = useState(false)
  // Seed the selection once for each `initial` the panel is opened with.
  const [seededFrom, setSeededFrom] = useState<RetrieveInitial | undefined>(undefined)
  if (open && initial && seededFrom !== initial) {
    setSeededFrom(initial)
    setChosenEnv(initial.sourceEnvId)
    setSelected(new Set(initial.changeIds))
    setQuery('')
    setTypeFilter(null)
    setError(null)
  }

  const all = environments ?? []
  const usable = all.filter((environment) => unavailableReason(environment.availability) === null)
  const chosenUsable = chosenEnv !== null && usable.some((environment) => environment.id === chosenEnv)
  const sourceEnvId = chosenUsable ? chosenEnv : (usable[0]?.id ?? null)
  const sourceLabel = all.find((environment) => environment.id === sourceEnvId)?.label ?? null

  // Plain SWR (no `keepPreviousData`), so switching Environments never shows the previous one's Changes.
  const listingKey =
    open && sourceEnvId
      ? `/api/projects/${encodeURIComponent(projectId)}/retrieve/changes?sourceEnvId=${encodeURIComponent(sourceEnvId)}`
      : null
  const listingQuery = useSWR<ChangeListingResponse>(listingKey, fetchListing)
  const listing = useOrgDetailStatus(listingKey, listingQuery, fetchListing, LISTING_ERROR_FALLBACK)

  const rows = (listingQuery.data?.changes ?? []).map(toPickerChange)
  const types = changeTypes(rows)
  const activeType = typeFilter !== null && types.includes(typeFilter) ? typeFilter : null
  const visible = visibleChanges(rows, { query, type: activeType })
  const header = headerState(selected, visible)

  function chooseEnvironment(id: string) {
    if (id === sourceEnvId) return
    setChosenEnv(id)
    setSelected(new Set())
    setTypeFilter(null)
    setError(null)
  }

  async function start() {
    const checked = buildRetrieveBody(sourceEnvId, [...selected])
    if (!checked.ok) {
      setError(checked.message)
      return
    }
    setError(null)
    setIsStarting(true)
    try {
      const { job } = await requestJson<{ job: ProjectRetrieveJob }>(
        `/api/projects/${encodeURIComponent(projectId)}/retrieve`,
        { method: 'POST', body: JSON.stringify(checked.body) },
        START_ERROR,
      )
      setSelected(new Set())
      setQuery('')
      setTypeFilter(null)
      onOpenChange(false)
      onStarted(toRetrieveJobView(job))
    } catch (caught) {
      // R2.14: keep the sheet open with the selection.
      setError(errorMessage(caught, START_ERROR))
    } finally {
      setIsStarting(false)
    }
  }

  const envLegendId = `${ids}-env`
  const searchId = `${ids}-search`
  const typeId = `${ids}-type`
  const countId = `${ids}-count`
  const noListing = listingQuery.data === undefined

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent variant="sheet" className="gap-0 overflow-hidden p-0">
        <DialogHeader className="shrink-0 border-b p-4 pr-12">
          <DialogTitle>Retrieve changes</DialogTitle>
          <DialogDescription>
            Choose an environment and the changes to retrieve into this project. Only those components&apos; files are
            written.
          </DialogDescription>
        </DialogHeader>

        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
          {environmentsError ? (
            <p role="alert" className="text-sm text-destructive">
              Could not load environments. {environmentsError}
            </p>
          ) : null}
          {environments && all.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No environments are saved.{' '}
              <Link
                href="/settings/environments"
                className="rounded-sm underline underline-offset-4 outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
              >
                Set up environments
              </Link>
            </p>
          ) : null}

          {all.length > 0 ? (
            <fieldset className="flex flex-col gap-2" aria-labelledby={envLegendId}>
              <legend id={envLegendId} className="text-xs font-medium">
                Source environment
              </legend>
              <div className="grid gap-2 sm:grid-cols-2">
                {all.map((environment) => {
                  const reason = unavailableReason(environment.availability)
                  const reasonId = `${ids}-env-${environment.id}-reason`
                  const checked = environment.id === sourceEnvId
                  return (
                    <label
                      key={environment.id}
                      className={cn(
                        'flex items-start gap-2 rounded-lg border p-3 text-sm has-focus-visible:ring-3 has-focus-visible:ring-ring/50',
                        checked && 'border-primary/50 bg-primary/5',
                        reason !== null && 'cursor-not-allowed opacity-70',
                      )}
                    >
                      <input
                        type="radio"
                        name={`${ids}-source`}
                        value={environment.id}
                        checked={checked}
                        disabled={reason !== null || isStarting}
                        aria-describedby={reason !== null ? reasonId : undefined}
                        onChange={() => chooseEnvironment(environment.id)}
                        className="mt-0.5 accent-primary outline-none"
                      />
                      <span className="flex min-w-0 flex-1 flex-col gap-1">
                        <span className="flex flex-wrap items-center gap-2">
                          <span className="truncate font-medium">{environment.label}</span>
                          <StatusPill tone={reason === null ? 'success' : 'danger'} dot>
                            {reason === null ? 'Available' : 'Unavailable'}
                          </StatusPill>
                        </span>
                        {reason !== null ? (
                          <span id={reasonId} className="text-xs text-muted-foreground">
                            Unavailable: {reason}
                          </span>
                        ) : null}
                      </span>
                    </label>
                  )
                })}
              </div>
              {environments && usable.length === 0 ? (
                <p className="text-sm text-muted-foreground">No environment is available to retrieve from.</p>
              ) : null}
            </fieldset>
          ) : null}

          {sourceEnvId ? (
            <section aria-label={`Changes in ${sourceLabel ?? 'the source environment'}`} className="flex flex-col gap-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-xs font-medium">Changes</h3>
                {listing.view.kind !== 'error' ? (
                  <OrgDetailStatus view={listing.view} onRefresh={() => void listing.refresh()} label="changes" />
                ) : null}
              </div>

              {noListing && listing.view.kind === 'error' ? (
                <ErrorNotice
                  error={listing.failure}
                  fallback={LISTING_ERROR_FALLBACK}
                  onRetry={() => void listing.refresh()}
                  retrying={listing.view.retrying}
                  retryLabel="changes"
                />
              ) : null}

              {!noListing ? (
                <>
                  <div className="flex flex-col gap-2 sm:flex-row">
                    <div className="relative flex-1">
                      <label htmlFor={searchId} className="sr-only">
                        Filter changes by type or name
                      </label>
                      <Search
                        aria-hidden="true"
                        className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
                      />
                      <input
                        id={searchId}
                        type="search"
                        placeholder="Filter by type or name"
                        value={query}
                        onChange={(event) => setQuery(event.target.value)}
                        className={cn(INPUT_CLASS, 'pl-8')}
                      />
                    </div>
                    <div className="sm:w-52">
                      <label htmlFor={typeId} className="sr-only">
                        Metadata type
                      </label>
                      <select
                        id={typeId}
                        value={activeType ?? ''}
                        onChange={(event) => setTypeFilter(event.target.value === '' ? null : event.target.value)}
                        className={INPUT_CLASS}
                      >
                        <option value="">All types</option>
                        {types.map((type) => (
                          <option key={type} value={type}>
                            {type}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  {rows.length === 0 ? (
                    <p className="text-sm text-muted-foreground">No changes found in this environment.</p>
                  ) : (
                    <div className="overflow-x-auto rounded-lg border">
                      <table className="w-full text-left text-sm">
                        <thead className="bg-muted/50 text-xs text-muted-foreground">
                          <tr>
                            <th scope="col" className="w-10 px-3 py-2">
                              <HeaderCheckbox
                                state={header}
                                disabled={visible.every((change) => change.deleted)}
                                onChange={(checked) =>
                                  setSelected((current) =>
                                    checked ? selectVisible(current, visible) : clearVisible(current, visible),
                                  )
                                }
                              />
                            </th>
                            <th scope="col" className="px-3 py-2 font-medium">
                              Type
                            </th>
                            <th scope="col" className="px-3 py-2 font-medium">
                              Name
                            </th>
                            <th scope="col" className="px-3 py-2 font-medium">
                              Last modified
                            </th>
                            <th scope="col" className="px-3 py-2 font-medium">
                              Modified by
                            </th>
                          </tr>
                        </thead>
                        <tbody className="divide-y">
                          {visible.length === 0 ? (
                            <tr>
                              <td colSpan={5} className="px-3 py-4 text-center text-muted-foreground">
                                No changes match the filter.
                              </td>
                            </tr>
                          ) : (
                            visible.map((change) => (
                              <tr key={change.id} className={cn(change.deleted && 'text-muted-foreground')}>
                                <td className="px-3 py-2">
                                  <input
                                    type="checkbox"
                                    aria-label={`Select ${change.type} ${change.name}`}
                                    className={CHECKBOX_CLASS}
                                    checked={!change.deleted && selected.has(change.id)}
                                    disabled={change.deleted}
                                    onChange={() => setSelected((current) => toggleChange(current, change))}
                                  />
                                </td>
                                <td className="px-3 py-2 whitespace-nowrap">{change.type}</td>
                                <td className="max-w-64 px-3 py-2">
                                  <span className="block truncate" title={change.name}>
                                    {change.name}
                                  </span>
                                  {change.deleted ? <span className="text-xs">Deleted in the org</span> : null}
                                </td>
                                <td className="px-3 py-2 whitespace-nowrap" suppressHydrationWarning>
                                  {formatModified(change.lastModifiedDate)}
                                </td>
                                <td className="px-3 py-2 whitespace-nowrap">{change.lastModifiedByName ?? '—'}</td>
                              </tr>
                            ))
                          )}
                        </tbody>
                      </table>
                    </div>
                  )}
                </>
              ) : listingQuery.isLoading ? (
                <p className="text-sm text-muted-foreground">Loading changes…</p>
              ) : null}
            </section>
          ) : null}
        </div>

        <div className="flex shrink-0 flex-col gap-2 border-t p-4">
          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:items-center sm:justify-between">
            <p id={countId} className="text-sm text-muted-foreground" aria-live="polite">
              {selected.size} of {rows.length} selected
            </p>
            <div className="flex flex-col-reverse gap-2 sm:flex-row">
              <DialogClose render={<Button type="button" variant="outline" />}>Cancel</DialogClose>
              <Button
                type="button"
                aria-describedby={countId}
                disabled={isStarting || !sourceEnvId || selected.size === 0}
                onClick={start}
              >
                {isStarting ? 'Starting…' : 'Retrieve'}
              </Button>
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
