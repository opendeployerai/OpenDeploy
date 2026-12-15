'use client'

import { useCallback, useState } from 'react'
import { Badge, ErrorNotice, SectionHeader } from '@/components/orgs/shared'
import { Button } from '@/components/ui/button'
import { formatTimestamp } from '@/lib/deployment-types'
import {
  dryRunEndpoint,
  environmentBlock,
  productionTarget,
  RUN_KIND_LABELS,
  shortId,
  typedLabelBody,
} from '@/lib/data-migration/run-panel-view'
import {
  isActiveRunStatus,
  planRunsEndpoint,
  requestDataJson,
  RUN_STATUS_LABELS,
  runStatusTone,
} from '@/lib/data-migration/screen-view'
import type { MigrationRun, PlanSummary } from '@/lib/data-migration/types'
import type { EnvironmentWithStatus } from '@/lib/environments/registry'
import { cn } from '@/lib/utils'
import { ConfirmActionDialog } from './run-panel/confirm-action-dialog'
import { RunDetail } from './run-panel/run-detail'
import { usePlanRuns } from './run-panel/use-runs'

export type RunPanelProps = {
  plan: PlanSummary
  environments: readonly EnvironmentWithStatus[] | null
  /** Called after a run is started, canceled, retried, or rolled back, so the plan list is read again. */
  onRunsChanged: () => void
}

/**
 * The runs of one Migration_Plan: Dry run and Run buttons, the plan's runs
 * newest first, and the selected run with its Dry_Run report (R6.2 to R6.4) or
 * live Run_Step rows (R10.1), Error_File downloads, and Cancel, Retry, and
 * Rollback (R10.6, R10.7, R12.1, R12.3). A Production_Environment target needs
 * its label typed before a run, retry, or rollback starts (R13.2, R13.3).
 */
export function RunPanel({ plan, environments, onRunsChanged }: RunPanelProps) {
  const runs = usePlanRuns(plan.id)
  const list = runs.data?.runs ?? null
  const [chosenRunId, setChosenRunId] = useState<string | null>(null)
  const [confirmingRun, setConfirmingRun] = useState(false)
  const [pending, setPending] = useState<'dry_run' | 'run' | null>(null)
  const [error, setError] = useState<unknown>(null)

  const blocked = environmentBlock(plan, environments)
  const production = productionTarget(plan.targetEnvId, environments)
  const noObjects = plan.objectCount === 0
  const activeWrite = list?.find((run) => run.kind !== 'dry_run' && isActiveRunStatus(run.status)) ?? null
  const selectedRunId = chosenRunId ?? list?.[0]?.id ?? null

  const { mutate: reloadRuns } = runs
  const changed = useCallback(() => {
    void reloadRuns()
    onRunsChanged()
  }, [reloadRuns, onRunsChanged])

  function started(run: MigrationRun) {
    setChosenRunId(run.id)
    changed()
  }

  async function start(kind: 'dry_run' | 'run', typedLabel: string | null) {
    setPending(kind)
    setError(null)
    try {
      const run =
        kind === 'dry_run'
          ? await requestDataJson<MigrationRun>(dryRunEndpoint(plan.id), { method: 'POST' }, 'Could not start the dry run.')
          : await requestDataJson<MigrationRun>(
              planRunsEndpoint(plan.id),
              { method: 'POST', body: JSON.stringify(typedLabelBody(typedLabel)) },
              'Could not start the run.',
            )
      setConfirmingRun(false)
      started(run)
    } catch (caught) {
      setError(caught)
    } finally {
      setPending(null)
    }
  }

  function startRun() {
    setError(null)
    if (production) setConfirmingRun(true)
    else void start('run', null)
  }

  return (
    <section aria-labelledby="plan-runs-heading" className="flex flex-col gap-4">
      <SectionHeader
        id="plan-runs-heading"
        title={`Runs of ${plan.name}`}
        description={
          <>
            {plan.sourceLabel ?? 'Removed environment'} <span aria-hidden>→</span>
            <span className="sr-only">to</span> {plan.targetLabel ?? 'Removed environment'}
            {production ? (
              <>
                {' '}
                <Badge tone="warning">Production target</Badge>
              </>
            ) : null}
          </>
        }
        actions={
          <>
            <Button
              size="sm"
              variant="outline"
              disabled={pending !== null || blocked !== null || noObjects}
              onClick={() => void start('dry_run', null)}
            >
              {pending === 'dry_run' ? 'Starting…' : 'Dry run'}
            </Button>
            <Button
              size="sm"
              disabled={pending !== null || blocked !== null || noObjects || environments === null || activeWrite !== null}
              onClick={startRun}
            >
              {pending === 'run' && !confirmingRun ? 'Starting…' : 'Run'}
            </Button>
          </>
        }
      />

      {blocked ? (
        <p role="status" className="rounded-lg border border-amber-500/40 bg-amber-500/5 p-3 text-sm">
          {blocked} Dry runs, runs, retries, and rollbacks of this plan are not possible until it is available.
        </p>
      ) : null}
      {noObjects ? <p className="text-sm text-muted-foreground">Add objects to the plan before you run it.</p> : null}
      {activeWrite ? (
        <p className="text-sm text-muted-foreground">
          {RUN_KIND_LABELS[activeWrite.kind]} {shortId(activeWrite.id)} is still running. Wait for it to finish before you
          start another run.
        </p>
      ) : null}
      {error && !confirmingRun ? <ErrorNotice error={error} fallback="Could not start the run." /> : null}

      {runs.error && !list ? <ErrorNotice error={runs.error} fallback="Could not load the runs of this plan." /> : null}
      {runs.isLoading && !list ? <p className="text-sm text-muted-foreground">Loading runs…</p> : null}
      {list && list.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          This plan has not been run yet. Start with a dry run to see what a run would load.
        </p>
      ) : null}

      {list && list.length > 0 ? (
        <div className="flex flex-col gap-6 lg:grid lg:grid-cols-[16rem_minmax(0,1fr)] lg:items-start">
          <RunList runs={list} selectedId={selectedRunId} onSelect={setChosenRunId} />
          <div className="min-w-0">
            {selectedRunId ? (
              <RunDetail
                key={selectedRunId}
                runId={selectedRunId}
                environments={environments}
                blocked={blocked}
                onStarted={started}
                onChanged={changed}
                onSelectRun={setChosenRunId}
              />
            ) : null}
          </div>
        </div>
      ) : null}

      {confirmingRun && production ? (
        <ConfirmActionDialog
          title={`Run ${plan.name} in ${production.label}?`}
          description={`This loads records from ${plan.sourceLabel ?? 'the source org'} into the production org ${production.label}.`}
          requiredLabel={production.label}
          confirmText={`Run in ${production.label}`}
          busyText="Starting run…"
          busy={pending === 'run'}
          error={error}
          errorFallback="Could not start the run."
          onConfirm={(typed) => void start('run', typed)}
          onClose={() => {
            setConfirmingRun(false)
            setError(null)
          }}
        />
      ) : null}
    </section>
  )
}

function RunList({
  runs,
  selectedId,
  onSelect,
}: {
  runs: readonly MigrationRun[]
  selectedId: string | null
  onSelect: (id: string) => void
}) {
  return (
    <ul aria-label="Runs" className="divide-y rounded-lg border">
      {runs.map((run) => {
        const selected = run.id === selectedId
        return (
          <li key={run.id} className={cn(selected && 'bg-muted/50')} aria-current={selected ? 'true' : undefined}>
            <button
              type="button"
              onClick={() => onSelect(run.id)}
              className="flex w-full flex-col gap-1 px-3 py-2 text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
            >
              <span className="flex flex-wrap items-center gap-2 text-sm font-medium">
                {RUN_KIND_LABELS[run.kind]}
                <Badge tone={runStatusTone(run.status)}>{RUN_STATUS_LABELS[run.status]}</Badge>
              </span>
              <time dateTime={run.startedAt} className="text-xs text-muted-foreground">
                {formatTimestamp(run.startedAt)}
              </time>
            </button>
          </li>
        )
      })}
    </ul>
  )
}
