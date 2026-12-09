'use client'

import Link from 'next/link'
import { useId, useState, type FormEvent, type ReactNode } from 'react'
import useSWRInfinite from 'swr/infinite'
import { Button } from '@/components/ui/button'
import {
  ACTIVITY_PAGE_SIZE,
  ACTIVITY_PANEL_PAGE_SIZE,
  EMPTY_ACTIVITY_FILTERS,
  OUTCOME_LABELS,
  OUTCOME_OPTIONS,
  activityClientLabel,
  activityEventLabel,
  activityPageKey,
  dateRangeError,
  type ActivityEntry,
  type ActivityFilters,
  type ActivityPage,
  type ActivityQuery,
} from '@/lib/agent/activity'
import { formatTime } from '@/lib/agent/screen'
import { requestJson } from '@/lib/environments/settings-view'
import type { AuditOutcome } from '@/mcp/audit'
import { cn } from '@/lib/utils'

const AGENT_SETTINGS_PATH = '/settings/agent'
const LOAD_ERROR = 'Could not load the agent activity.'

const INPUT_CLASS =
  'h-8 rounded-md border bg-background px-3 text-sm text-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/50 aria-invalid:border-destructive'

function fetchPage(url: string) {
  return requestJson<ActivityPage>(url, { cache: 'no-store' }, LOAD_ERROR)
}

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message ? error.message : LOAD_ERROR
}

/** Pages of Agent_Activity_Log entries, newest first, following the keyset cursor. */
function useActivity(query: Omit<ActivityQuery, 'cursor'>) {
  const result = useSWRInfinite<ActivityPage>(activityPageKey(query), fetchPage)
  const pages = result.data ?? []
  const entries = pages.flatMap((page) => page.items)
  const last = pages[pages.length - 1]
  return {
    entries: result.data ? entries : null,
    hasMore: last ? last.nextCursor !== null : false,
    isLoading: result.isLoading,
    isLoadingMore: result.isValidating && result.size > pages.length,
    error: result.error ? errorMessage(result.error) : null,
    loadMore: () => result.setSize(result.size + 1),
  }
}

/** The global agent activity feed with filters for client, tool, outcome, and date (R25.6). */
export function AgentActivityFeed() {
  const [filters, setFilters] = useState<ActivityFilters>(EMPTY_ACTIVITY_FILTERS)
  const activity = useActivity({ ...filters, limit: ACTIVITY_PAGE_SIZE })

  return (
    <div className="flex min-h-screen flex-col">
      <header className="border-b">
        <div className="mx-auto flex w-full max-w-5xl flex-col gap-3 px-6 py-6 md:px-10">
          <Link
            href={AGENT_SETTINGS_PATH}
            className="w-fit text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
          >
            ← Agent access
          </Link>
          <div className="flex flex-col gap-1">
            <h1 className="text-xl font-semibold tracking-tight">Agent activity</h1>
            <p className="text-sm text-muted-foreground">
              Every tool call an agent made and every approval event, newest first.
            </p>
          </div>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-6 px-6 py-8 md:px-10">
        <ActivityFilterForm key={JSON.stringify(filters)} filters={filters} onApply={setFilters} />
        <ActivityList {...activity} emptyText="No agent activity matches these filters." />
      </main>
    </div>
  )
}

/** The Agent activity panel on a deployment or Promotion screen (R25.7). */
export function AgentActivityPanel({ relatedId }: { relatedId: string }) {
  const activity = useActivity({ relatedId, limit: ACTIVITY_PANEL_PAGE_SIZE })
  const headingId = useId()
  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-3">
      <h2 id={headingId} className="text-sm font-medium text-muted-foreground">
        Agent activity
      </h2>
      <ActivityList {...activity} emptyText="No agent activity for this yet." />
    </section>
  )
}

export function ActivityFilterForm({
  filters,
  onApply,
}: {
  filters: ActivityFilters
  onApply: (filters: ActivityFilters) => void
}) {
  const ids = useId()
  const [draft, setDraft] = useState<ActivityFilters>(filters)
  const [error, setError] = useState<string | null>(null)

  function set<K extends keyof ActivityFilters>(key: K, value: ActivityFilters[K]) {
    setDraft((current) => ({ ...current, [key]: value }))
  }

  function submit(event: FormEvent) {
    event.preventDefault()
    const rangeError = dateRangeError(draft)
    setError(rangeError)
    if (!rangeError) onApply({ ...draft, client: draft.client.trim(), tool: draft.tool.trim() })
  }

  return (
    <form
      onSubmit={submit}
      noValidate
      aria-label="Filter agent activity"
      className="flex flex-col gap-3 rounded-lg border p-4"
    >
      <div className="flex flex-wrap items-end gap-3">
        <FilterField id={`${ids}-client`} label="Client">
          <input
            id={`${ids}-client`}
            value={draft.client}
            placeholder="Any client"
            onChange={(event) => set('client', event.target.value)}
            className={cn(INPUT_CLASS, 'w-40')}
          />
        </FilterField>
        <FilterField id={`${ids}-tool`} label="Tool">
          <input
            id={`${ids}-tool`}
            value={draft.tool}
            placeholder="Any tool"
            onChange={(event) => set('tool', event.target.value)}
            className={cn(INPUT_CLASS, 'w-48')}
          />
        </FilterField>
        <FilterField id={`${ids}-outcome`} label="Outcome">
          <select
            id={`${ids}-outcome`}
            value={draft.outcome}
            onChange={(event) => set('outcome', event.target.value as '' | AuditOutcome)}
            className={INPUT_CLASS}
          >
            {OUTCOME_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </FilterField>
        <FilterField id={`${ids}-since`} label="From">
          <input
            id={`${ids}-since`}
            type="date"
            value={draft.since}
            aria-invalid={error ? true : undefined}
            onChange={(event) => set('since', event.target.value)}
            className={INPUT_CLASS}
          />
        </FilterField>
        <FilterField id={`${ids}-until`} label="To">
          <input
            id={`${ids}-until`}
            type="date"
            value={draft.until}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? `${ids}-error` : undefined}
            onChange={(event) => set('until', event.target.value)}
            className={INPUT_CLASS}
          />
        </FilterField>
        <div className="flex gap-2">
          <Button type="submit" size="sm">
            Apply
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={() => onApply(EMPTY_ACTIVITY_FILTERS)}>
            Clear
          </Button>
        </div>
      </div>
      <p className="text-xs text-muted-foreground">Dates are whole days in UTC.</p>
      {error ? (
        <p id={`${ids}-error`} role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </form>
  )
}

function FilterField({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-xs text-muted-foreground">
        {label}
      </label>
      {children}
    </div>
  )
}

/** The entries with time, client, tool or approval event, outcome, error code, and summary. */
export function ActivityList({
  entries,
  hasMore,
  isLoading,
  isLoadingMore,
  error,
  emptyText,
  loadMore,
}: {
  entries: readonly ActivityEntry[] | null
  hasMore: boolean
  isLoading: boolean
  isLoadingMore: boolean
  error: string | null
  emptyText: string
  loadMore: () => void
}) {
  return (
    <div className="flex flex-col gap-3">
      {error ? (
        <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {isLoading && !entries ? <p className="text-sm text-muted-foreground">Loading agent activity…</p> : null}
      {entries && entries.length === 0 ? <p className="text-sm text-muted-foreground">{emptyText}</p> : null}
      {entries && entries.length > 0 ? (
        <ul className="divide-y rounded-lg border">
          {entries.map((entry) => (
            <ActivityRow key={entry.id} entry={entry} />
          ))}
        </ul>
      ) : null}
      {hasMore ? (
        <Button variant="outline" size="sm" className="w-fit" disabled={isLoadingMore} onClick={loadMore}>
          {isLoadingMore ? 'Loading…' : 'Load more'}
        </Button>
      ) : null}
    </div>
  )
}

function ActivityRow({ entry }: { entry: ActivityEntry }) {
  const failed = entry.outcome === 'error' || entry.outcome === 'denied'
  return (
    <li className="flex flex-col gap-1 px-4 py-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
        <span className="font-mono font-medium">{activityEventLabel(entry)}</span>
        <span
          className={cn(
            'rounded-md border px-2 py-0.5 text-xs font-medium',
            failed && 'border-destructive/40 text-destructive',
          )}
        >
          {OUTCOME_LABELS[entry.outcome]}
        </span>
        {entry.errorCode ? <code className="font-mono text-xs text-destructive">{entry.errorCode}</code> : null}
        <span className="ml-auto text-xs text-muted-foreground">
          <time dateTime={entry.at}>{formatTime(entry.at)}</time>
        </span>
      </div>
      <span className="text-xs text-muted-foreground">{activityClientLabel(entry)}</span>
      {entry.summary ? <p className="text-sm break-words">{entry.summary}</p> : null}
    </li>
  )
}
