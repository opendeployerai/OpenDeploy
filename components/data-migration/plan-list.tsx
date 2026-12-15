import { Badge, ErrorNotice } from '@/components/orgs/shared'
import { Button } from '@/components/ui/button'
import { RUN_STATUS_LABELS, runStatusTone } from '@/lib/data-migration/screen-view'
import type { PlanSummary } from '@/lib/data-migration/types'
import { formatTimestamp } from '@/lib/deployment-types'
import type { Environment } from '@/lib/storage/types'
import { cn } from '@/lib/utils'

export type PlanListProps = {
  plans: readonly PlanSummary[] | null
  isLoading: boolean
  error: unknown
  /** Saved Environments, used to mark production targets. `null` while they load. */
  environments: readonly Pick<Environment, 'id' | 'orgType'>[] | null
  selectedId: string | null
  onOpen: (plan: PlanSummary) => void
  onDuplicate: (plan: PlanSummary) => void
  onDelete: (plan: PlanSummary) => void
}

/**
 * The saved Migration_Plans with name, source and target Environment labels,
 * number of Plan_Objects, and the status and finish time of the latest
 * Migration_Run (R1.1), plus Duplicate and Delete (R1.6, R1.7).
 */
export function PlanList({ plans, isLoading, error, environments, selectedId, onOpen, onDuplicate, onDelete }: PlanListProps) {
  const production = new Set((environments ?? []).filter((env) => env.orgType === 'production').map((env) => env.id))
  return (
    <div className="flex flex-col gap-3">
      {error ? <ErrorNotice error={error} fallback="Could not load the migration plans." /> : null}
      {isLoading && !plans ? <p className="text-sm text-muted-foreground">Loading migration plans…</p> : null}
      {plans && plans.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No migration plans yet. Use New plan to choose a source and target environment.
        </p>
      ) : null}
      {plans && plans.length > 0 ? (
        <ul aria-label="Migration plans" className="divide-y rounded-lg border">
          {plans.map((plan) => (
            <PlanRow
              key={plan.id}
              plan={plan}
              selected={plan.id === selectedId}
              productionTarget={production.has(plan.targetEnvId)}
              onOpen={() => onOpen(plan)}
              onDuplicate={() => onDuplicate(plan)}
              onDelete={() => onDelete(plan)}
            />
          ))}
        </ul>
      ) : null}
    </div>
  )
}

function environmentLabel(label: string | null): string {
  return label ?? 'Removed environment'
}

function PlanRow({
  plan,
  selected,
  productionTarget,
  onOpen,
  onDuplicate,
  onDelete,
}: {
  plan: PlanSummary
  selected: boolean
  productionTarget: boolean
  onOpen: () => void
  onDuplicate: () => void
  onDelete: () => void
}) {
  const latest = plan.latestRun
  const objects = plan.objectCount === 1 ? '1 object' : `${plan.objectCount} objects`
  return (
    <li
      className={cn('flex flex-wrap items-center gap-3 px-4 py-3', selected && 'bg-muted/50')}
      aria-current={selected ? 'true' : undefined}
    >
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <button
          type="button"
          onClick={onOpen}
          className="w-fit truncate text-left text-sm font-medium underline-offset-4 outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50"
        >
          {plan.name}
        </button>
        <span className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          <span>
            {environmentLabel(plan.sourceLabel)} <span aria-hidden>→</span>
            <span className="sr-only">to</span> {environmentLabel(plan.targetLabel)}
          </span>
          {productionTarget ? <Badge tone="warning">Production target</Badge> : null}
          <span aria-hidden>·</span>
          <span>{objects}</span>
        </span>
      </div>

      <div className="flex shrink-0 flex-col items-end gap-0.5 text-xs text-muted-foreground">
        {latest ? (
          <>
            <Badge tone={runStatusTone(latest.status)}>{RUN_STATUS_LABELS[latest.status]}</Badge>
            {latest.finishedAt ? (
              <span>
                Finished <time dateTime={latest.finishedAt}>{formatTimestamp(latest.finishedAt)}</time>
              </span>
            ) : null}
          </>
        ) : (
          <span>Never run</span>
        )}
      </div>

      <div className="flex shrink-0 gap-1">
        <Button variant="ghost" size="sm" aria-label={`Duplicate ${plan.name}`} onClick={onDuplicate}>
          Duplicate
        </Button>
        <Button variant="ghost" size="sm" className="text-destructive" aria-label={`Delete ${plan.name}`} onClick={onDelete}>
          Delete
        </Button>
      </div>
    </li>
  )
}
