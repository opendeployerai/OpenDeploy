'use client'

import { Button } from '@/components/ui/button'
import {
  changeHeading,
  CHANGE_CLASS_LABELS,
  describeBaseline,
  summarizeChanges,
} from '@/lib/projects/project-detail-view'
import type { LocalChangesResult } from '@/lib/projects/local-changes'

export type { ProjectDetailResponse } from '@/components/project/project-detail-types'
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
