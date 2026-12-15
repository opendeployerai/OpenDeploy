'use client'

import { useState } from 'react'
import { Badge, ErrorNotice, SectionHeader } from '@/components/orgs/shared'
import { COMPARISON_STATUS_LABELS, isActiveComparisonStatus } from '@/lib/data-migration/compare-view'
import type { DataComparison, PlanSummary } from '@/lib/data-migration/types'
import type { EnvironmentWithStatus } from '@/lib/environments/registry'
import { cn } from '@/lib/utils'
import { ComparisonResult } from './compare/comparison-result'
import { StartComparison } from './compare/start-comparison'
import { useComparisons } from './compare/use-comparisons'

export type CompareTabProps = {
  /** Every saved plan; a comparison can start from one (R15.1). `null` while they load. */
  plans: readonly PlanSummary[] | null
  /** The plan selected on the screen, offered as the starting point. */
  selectedPlan: PlanSummary | null
  environments: readonly EnvironmentWithStatus[] | null
  /** Called after "Copy missing records" starts a run, so the plan list is read again. */
  onRunsChanged: () => void
}

/**
 * Data_Comparisons between two orgs (R15, R16): start one from a plan or for
 * one object, pick the Match_Key, and open a comparison to see its category
 * counts, its different records, the CSV export, and "Copy missing records".
 * Comparisons only read from both orgs.
 */
export function CompareTab({ plans, selectedPlan, environments, onRunsChanged }: CompareTabProps) {
  const comparisons = useComparisons()
  const [openId, setOpenId] = useState<string | null>(null)
  const list = comparisons.data?.comparisons ?? null
  const shownId = openId ?? list?.[0]?.id ?? null

  function started(comparison: DataComparison) {
    setOpenId(comparison.id)
    void comparisons.mutate()
  }

  return (
    <div className="flex flex-col gap-6 lg:grid lg:grid-cols-[26rem_minmax(0,1fr)] lg:items-start">
      <div className="flex flex-col gap-6">
        <section aria-labelledby="compare-heading" className="flex flex-col gap-3">
          <SectionHeader
            id="compare-heading"
            title="Compare data"
            description="Compare records between two orgs. A comparison only reads from both orgs."
          />
          <StartComparison
            key={selectedPlan?.id ?? 'none'}
            plans={plans}
            selectedPlan={selectedPlan}
            environments={environments}
            onStarted={started}
          />
        </section>
        <section aria-labelledby="compare-recent-heading" className="flex flex-col gap-3">
          <SectionHeader
            id="compare-recent-heading"
            title="Recent comparisons"
            description="Results are kept for 7 days."
          />
          <ComparisonList
            comparisons={list}
            error={comparisons.error}
            plans={plans}
            environments={environments}
            selectedId={shownId}
            onOpen={setOpenId}
          />
        </section>
      </div>
      <div className="min-w-0">
        {shownId ? (
          <ComparisonResult key={shownId} comparisonId={shownId} onRunsChanged={onRunsChanged} />
        ) : list ? (
          <p className="text-sm text-muted-foreground">Start a comparison to see its results here.</p>
        ) : null}
      </div>
    </div>
  )
}

/** Recent Data_Comparisons, newest first. */
export function ComparisonList({
  comparisons,
  error,
  plans,
  environments,
  selectedId,
  onOpen,
}: {
  comparisons: readonly DataComparison[] | null
  error: unknown
  plans: readonly PlanSummary[] | null
  environments: readonly EnvironmentWithStatus[] | null
  selectedId: string | null
  onOpen: (id: string) => void
}) {
  if (error && !comparisons) return <ErrorNotice error={error} fallback="Could not load the data comparisons." />
  if (!comparisons) return <p className="text-sm text-muted-foreground">Loading comparisons…</p>
  if (comparisons.length === 0) return <p className="text-sm text-muted-foreground">No comparisons yet.</p>

  const envLabel = (id: string) => environments?.find((env) => env.id === id)?.label ?? 'Removed environment'
  return (
    <ul className="flex flex-col gap-1">
      {comparisons.map((comparison) => {
        const plan = comparison.planId ? plans?.find((p) => p.id === comparison.planId) : null
        const title = plan
          ? plan.name
          : comparison.spec.objects.map((o) => o.object).join(', ') || 'Comparison'
        const selected = comparison.id === selectedId
        return (
          <li key={comparison.id}>
            <button
              type="button"
              onClick={() => onOpen(comparison.id)}
              aria-current={selected ? 'true' : undefined}
              className={cn(
                'flex w-full flex-col gap-0.5 rounded-md border px-3 py-2 text-left text-sm hover:bg-muted/50',
                selected && 'border-primary/50 bg-primary/5',
              )}
            >
              <span className="flex items-center justify-between gap-2">
                <span className="truncate font-medium">{title}</span>
                <Badge tone={isActiveComparisonStatus(comparison.status) ? 'primary' : comparison.status === 'failed' ? 'destructive' : 'neutral'}>
                  {COMPARISON_STATUS_LABELS[comparison.status]}
                </Badge>
              </span>
              <span className="text-xs text-muted-foreground">
                {envLabel(comparison.sourceEnvId)} → {envLabel(comparison.targetEnvId)} ·{' '}
                <time dateTime={comparison.startedAt}>{new Date(comparison.startedAt).toLocaleString()}</time>
              </span>
            </button>
          </li>
        )
      })}
    </ul>
  )
}
