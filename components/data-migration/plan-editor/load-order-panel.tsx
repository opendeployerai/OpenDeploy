'use client'

import { Badge, ErrorNotice } from '@/components/orgs/shared'
import { loadOrderRows, type LoadOrderView } from '@/lib/data-migration/plan-editor-view'

/**
 * The saved plan's Load_Order with each Deferred_Lookup marked (R3.5). A cycle
 * that cannot be broken arrives as a `plan_cycle` error naming its objects and
 * fields (R3.4).
 */
export function LoadOrderPanel({
  headingId,
  view,
  error,
  isLoading,
  hasObjects,
  dirty,
}: {
  headingId: string
  view: LoadOrderView | null
  error: unknown
  isLoading: boolean
  hasObjects: boolean
  /** The draft has unsaved changes, so the order shown may be out of date. */
  dirty: boolean
}) {
  const rows = view ? loadOrderRows(view) : []
  return (
    <div className="flex flex-col gap-2" data-slot="load-order">
      <h3 id={headingId} className="text-sm font-medium">
        Load order
      </h3>
      <p className="text-xs text-muted-foreground">
        Parents load before the records that point to them. A deferred lookup is left blank on the first load and set by a
        second pass after the referenced records exist.
      </p>
      {dirty && hasObjects ? (
        <p className="text-xs text-amber-700 dark:text-amber-400">Save the plan to see the order of your changes.</p>
      ) : null}
      {!hasObjects ? <p className="text-sm text-muted-foreground">Add objects to see the order they load in.</p> : null}
      {hasObjects && error ? <ErrorNotice error={error} fallback="Could not work out the load order." /> : null}
      {hasObjects && isLoading && !view ? <p className="text-sm text-muted-foreground">Working out the load order…</p> : null}
      {hasObjects && view && !error ? (
        <ol className="divide-y rounded-lg border" aria-labelledby={headingId}>
          {rows.map((row) => (
            <li key={row.object} className="flex flex-col gap-1 px-4 py-2 text-sm" data-object={row.object}>
              <div className="flex flex-wrap items-center gap-2">
                <span className="w-6 text-right text-xs text-muted-foreground tabular-nums">{row.position}.</span>
                <span className="font-mono">{row.object}</span>
              </div>
              {row.after.length > 0 || row.deferred.length > 0 ? (
                <div className="ml-8 flex flex-wrap gap-1.5 text-xs">
                  {row.after.map((edge) => (
                    <Badge key={`a-${edge.field}-${edge.to}`}>
                      {edge.field} → {edge.to}
                    </Badge>
                  ))}
                  {row.deferred.map((edge) => (
                    <Badge key={`d-${edge.field}-${edge.to}`} tone="warning">
                      Deferred: {edge.field} → {edge.to}
                    </Badge>
                  ))}
                </div>
              ) : null}
            </li>
          ))}
        </ol>
      ) : null}
    </div>
  )
}
