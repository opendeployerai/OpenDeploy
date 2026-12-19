'use client'

import { useEffect, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { exactReadTime, formatReadTime, type DetailView } from '@/lib/org-details/view-state'

const TICK_MS = 30_000

/** The current time, updated every 30 seconds so relative Read_Times stay current. */
function useNow(fixed: number | undefined): number {
  const [now, setNow] = useState(() => fixed ?? Date.now())
  useEffect(() => {
    if (fixed !== undefined) return
    const timer = setInterval(() => setNow(Date.now()), TICK_MS)
    return () => clearInterval(timer)
  }, [fixed])
  return fixed ?? now
}

function ReadTime({ readAt, now }: { readAt: string; now: number }) {
  const exact = exactReadTime(readAt)
  return (
    // tabIndex makes the exact time reachable by keyboard focus as well as hover (R3.9).
    <time dateTime={readAt} title={exact} aria-label={`${formatReadTime(readAt, now)} (${exact})`} tabIndex={0} suppressHydrationWarning>
      {formatReadTime(readAt, now)}
    </time>
  )
}

/**
 * The Read_Time, Refresh control, and failure or retry status of one Org_Detail
 * (org-metadata-cache R3.6–R3.9, R7.1–R7.3). Renders nothing while the first
 * request is loading; the screen shows its own loading state.
 */
export function OrgDetailStatus({
  view,
  onRefresh,
  label,
  now: fixedNow,
  className,
}: {
  view: DetailView
  onRefresh: () => void
  /** Names what is refreshed in the button's accessible label, such as "environments". */
  label: string
  /** Fixed current time in ms, for tests; otherwise the clock, updated every 30 seconds. */
  now?: number
  className?: string
}) {
  const now = useNow(fixedNow)
  if (view.kind === 'loading') {
    return view.retrying ? (
      <p role="status" className={cn('text-xs text-muted-foreground', className)}>
        Retrying…
      </p>
    ) : null
  }

  if (view.kind === 'error') {
    return (
      <div className={cn('flex flex-wrap items-center gap-2 text-xs', className)}>
        <p role="alert" className="text-destructive">
          {view.message}
        </p>
        <Button variant="outline" size="xs" aria-label={`Retry loading ${label}`} disabled={view.retrying} onClick={onRefresh}>
          {view.retrying ? 'Retrying…' : 'Retry'}
        </Button>
      </div>
    )
  }

  const busy = view.refreshing || view.retrying
  return (
    <div className={cn('flex flex-wrap items-center gap-2 text-xs text-muted-foreground', className)}>
      {view.readAt !== null ? <ReadTime readAt={view.readAt} now={now} /> : null}
      <Button variant="ghost" size="xs" aria-label={`Refresh ${label}`} disabled={busy} onClick={onRefresh}>
        <RefreshCw aria-hidden="true" className={cn(busy && 'animate-spin')} />
        {view.retrying ? 'Retrying…' : view.refreshing ? 'Refreshing…' : 'Refresh'}
      </Button>
      {busy ? (
        <span role="status" className="sr-only">
          {view.retrying ? `Retrying ${label}` : `Refreshing ${label}`}
        </span>
      ) : null}
      {view.kind === 'ready-with-warning' ? (
        <p role="alert" className="font-medium text-amber-700 dark:text-amber-400">
          Could not refresh: {view.message}
        </p>
      ) : null}
    </div>
  )
}
