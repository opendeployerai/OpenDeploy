'use client'

import Link from 'next/link'
import { AlertTriangle, CheckCircle2, Loader2, XCircle } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import type { ProjectRetrieveSelection } from '@/lib/projects/retrieve'
import type { RetrieveJobView } from '@/lib/projects/retrieve-job-view'
import { elapsedLabel, type RetrieveStatusState } from '@/lib/projects/retrieve-status'
import { cn } from '@/lib/utils'

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`
}

/** What was asked for, such as "3 changes" or "2 metadata types". */
export function selectionLabel(selection: ProjectRetrieveSelection, count: number): string {
  switch (selection.kind) {
    case 'changes':
      return plural(count, 'change', 'changes')
    case 'types':
      return plural(count, 'metadata type', 'metadata types')
    case 'manifest':
      return 'a manifest'
  }
}

export function runningText(job: RetrieveJobView): string {
  return `Retrieving ${selectionLabel(job.selection, job.selectedCount)} from ${job.sourceLabel}`
}

export function succeededText(job: RetrieveJobView): string {
  return `Retrieved ${plural(job.componentCount, 'component', 'components')} (${plural(job.fileCount, 'file', 'files')}) from ${job.sourceLabel}`
}

export const LOST_TEXT = 'The result of this retrieve is no longer available.'
export const FILES_MAY_HAVE_CHANGED_TEXT = 'Some project files may have changed.'

/** The text written to the polite live region for a state (R6.3). Empty while idle. */
export function retrieveAnnouncement(state: RetrieveStatusState): string {
  switch (state.kind) {
    case 'idle':
      return ''
    case 'running':
      return `${runningText(state.job)}.`
    case 'succeeded':
      return `${succeededText(state.job)}.`
    case 'failed':
      return `The retrieve from ${state.job.sourceLabel} failed. ${state.job.message ?? ''}`.trim()
    case 'lost':
      return LOST_TEXT
  }
}

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    // `elapsedLabel` clamps to 0 s until the first tick when `now` predates the start.
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [active])
  return now
}

export type RetrieveStatusProps = {
  state: RetrieveStatusState
  /** The last poll failed for a reason other than 404. */
  checkFailed: boolean
  /** The address of the Local changes tab. */
  changesHref: string
  onRetry: (job: RetrieveJobView) => void
  onDismiss: () => void
}

const BANNER_CLASS = 'flex flex-wrap items-start justify-between gap-3 rounded-lg border p-4 text-sm'

/** The Retrieve_Status banner for the current or most recent Retrieve_Job (R1.4, R1.6, R1.8 to R1.11). */
export function RetrieveStatus({ state, checkFailed, changesHref, onRetry, onDismiss }: RetrieveStatusProps) {
  const now = useNow(state.kind === 'running')

  return (
    <>
      <p role="status" aria-live="polite" aria-atomic="true" className="sr-only" data-slot="retrieve-announcer">
        {retrieveAnnouncement(state)}
      </p>
      {state.kind === 'idle' ? null : (
        <section
          aria-label="Retrieve status"
          data-slot="retrieve-status"
          data-state={state.kind}
          className={cn(
            BANNER_CLASS,
            state.kind === 'failed' ? 'border-destructive/40 bg-destructive/5' : 'bg-muted/40',
            state.kind === 'succeeded' && 'border-success/40 bg-success/5',
          )}
        >
          <Body state={state} now={now} checkFailed={checkFailed} />
          <div className="flex flex-wrap items-center gap-2">
            {state.kind === 'succeeded' ? (
              <Link href={changesHref} className="text-sm underline underline-offset-4 focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50 rounded-sm">
                View local changes
              </Link>
            ) : null}
            {state.kind === 'failed' ? (
              <Button size="sm" variant="outline" onClick={() => onRetry(state.job)}>
                Retry
              </Button>
            ) : null}
            {state.kind !== 'running' ? (
              <Button size="sm" variant="ghost" onClick={onDismiss}>
                Dismiss
              </Button>
            ) : null}
          </div>
        </section>
      )}
    </>
  )
}

function Body({
  state,
  now,
  checkFailed,
}: {
  state: Exclude<RetrieveStatusState, { kind: 'idle' }>
  now: number
  checkFailed: boolean
}) {
  switch (state.kind) {
    case 'running':
      return (
        <div className="flex min-w-0 items-start gap-2">
          <Loader2 aria-hidden="true" className="mt-0.5 size-4 shrink-0 animate-spin text-muted-foreground" />
          <div className="flex min-w-0 flex-col gap-0.5">
            <p className="font-medium">{runningText(state.job)}</p>
            <p className="text-muted-foreground">
              <span className="sr-only">Elapsed time: </span>
              <span data-slot="retrieve-elapsed">{elapsedLabel(state.job.startedAt, now)}</span>
              {checkFailed ? <span> · Checking the retrieve…</span> : null}
            </p>
          </div>
        </div>
      )
    case 'succeeded':
      return (
        <div className="flex min-w-0 items-start gap-2">
          <CheckCircle2 aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-success" />
          <p className="font-medium">{succeededText(state.job)}</p>
        </div>
      )
    case 'failed':
      return (
        <div className="flex min-w-0 items-start gap-2 text-destructive">
          <XCircle aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          <div className="flex min-w-0 flex-col gap-0.5">
            <p className="font-medium">The retrieve from {state.job.sourceLabel} failed.</p>
            {state.job.message ? <p className="break-words">{state.job.message}</p> : null}
            {state.job.filesUnchanged ? null : <p>{FILES_MAY_HAVE_CHANGED_TEXT}</p>}
          </div>
        </div>
      )
    case 'lost':
      return (
        <div className="flex min-w-0 items-start gap-2">
          <AlertTriangle aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
          <p>{LOST_TEXT}</p>
        </div>
      )
  }
}
