'use client'

import { useEffect, useRef, useState } from 'react'
import { Badge, ErrorNotice } from '@/components/orgs/shared'
import { Button } from '@/components/ui/button'
import { formatTimestamp } from '@/lib/deployment-types'
import {
  cancelRunEndpoint,
  plural,
  productionTarget,
  retryRunEndpoint,
  RUN_KIND_LABELS,
  runActions,
  shortId,
  typedLabelBody,
  type PanelEnvironment,
  type RunView,
} from '@/lib/data-migration/run-panel-view'
import { isActiveRunStatus, requestDataJson, RUN_STATUS_LABELS, runStatusTone } from '@/lib/data-migration/screen-view'
import type { MigrationRun } from '@/lib/data-migration/types'
import { ConfirmActionDialog } from './confirm-action-dialog'
import { DryRunReport } from './dry-run-report'
import { RollbackDialog } from './rollback-dialog'
import { RunStepsTable } from './run-steps-table'
import { useRun } from './use-runs'

export type RunDetailProps = {
  runId: string
  environments: readonly PanelEnvironment[] | null
  /** Why writes are blocked (R13.1), or `null`. */
  blocked: string | null
  /** A Retry_Run or Rollback was started from this run. */
  onStarted: (run: MigrationRun) => void
  /** The run was canceled or reached a Final_Status. */
  onChanged: () => void
  onSelectRun: (runId: string) => void
}

/** One run, read every 3 s while it or a child is active. */
export function RunDetail({ runId, environments, blocked, onStarted, onChanged, onSelectRun }: RunDetailProps) {
  const detail = useRun(runId)
  const view = detail.data ?? null
  const status = view?.run.status ?? null
  const previous = useRef(status)

  // Tell the panel when the run finishes, so the run list and the plan lock are read again.
  useEffect(() => {
    if (previous.current !== null && status !== null && isActiveRunStatus(previous.current) && !isActiveRunStatus(status)) {
      onChanged()
    }
    previous.current = status
  }, [status, onChanged])

  if (detail.error && !view) return <ErrorNotice error={detail.error} fallback="Could not load the run." />
  if (!view) return <p className="text-sm text-muted-foreground">Loading run…</p>
  return (
    <RunDetailView
      view={view}
      environments={environments}
      blocked={blocked}
      onStarted={onStarted}
      onUpdated={(run) => {
        void detail.mutate({ ...view, run }, { revalidate: true })
        onChanged()
      }}
      onSelectRun={onSelectRun}
    />
  )
}

type Dialog = 'retry' | 'rollback' | null

/** The run's header, Dry_Run report or Run_Step rows, children, and actions. Separate from the data hook for tests. */
export function RunDetailView({
  view,
  environments,
  blocked,
  onStarted,
  onUpdated,
  onSelectRun,
}: {
  view: RunView
  environments: readonly PanelEnvironment[] | null
  blocked: string | null
  onStarted: (run: MigrationRun) => void
  onUpdated: (run: MigrationRun) => void
  onSelectRun: (runId: string) => void
}) {
  const { run, steps, children } = view
  const actions = runActions(view)
  const [dialog, setDialog] = useState<Dialog>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const production = productionTarget(run.targetEnvId, environments)
  const report = run.kind === 'dry_run' ? (run.totals?.dryRun ?? null) : null

  async function cancel() {
    setBusy(true)
    setError(null)
    try {
      onUpdated(await requestDataJson<MigrationRun>(cancelRunEndpoint(run.id), { method: 'POST' }, 'Could not cancel the run.'))
    } catch (caught) {
      setError(caught)
    } finally {
      setBusy(false)
    }
  }

  async function retry(typedLabel: string | null) {
    setBusy(true)
    setError(null)
    try {
      const started = await requestDataJson<MigrationRun>(
        retryRunEndpoint(run.id),
        { method: 'POST', body: JSON.stringify(typedLabelBody(typedLabel)) },
        'Could not start the retry.',
      )
      setDialog(null)
      onStarted(started)
    } catch (caught) {
      setError(caught)
    } finally {
      setBusy(false)
    }
  }

  function startRetry() {
    setError(null)
    if (production) setDialog('retry')
    else void retry(null)
  }

  return (
    <article aria-label={`${RUN_KIND_LABELS[run.kind]} ${shortId(run.id)}`} className="flex flex-col gap-4" data-slot="run-detail">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex flex-col gap-1">
          <h3 className="flex flex-wrap items-center gap-2 text-sm font-medium">
            {RUN_KIND_LABELS[run.kind]} <span className="font-mono text-xs text-muted-foreground">{shortId(run.id)}</span>
            <Badge tone={runStatusTone(run.status)}>{RUN_STATUS_LABELS[run.status]}</Badge>
            {run.cancelRequested && isActiveRunStatus(run.status) ? <Badge tone="warning">Cancel requested</Badge> : null}
          </h3>
          <p className="text-xs text-muted-foreground">
            Started <time dateTime={run.startedAt}>{formatTimestamp(run.startedAt)}</time>
            {run.finishedAt ? (
              <>
                {' · '}Finished <time dateTime={run.finishedAt}>{formatTimestamp(run.finishedAt)}</time>
              </>
            ) : (
              <> · Stage: {run.stage}</>
            )}
            {run.actor === 'agent' ? ' · Started by an agent' : null}
          </p>
          {run.parentRunId ? (
            <button
              type="button"
              className="w-fit text-xs text-primary underline-offset-4 hover:underline"
              onClick={() => onSelectRun(run.parentRunId as string)}
            >
              Open the run this belongs to ({shortId(run.parentRunId)})
            </button>
          ) : null}
        </div>
        <div className="flex flex-wrap gap-2">
          {actions.cancel ? (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void cancel()}>
              {busy ? 'Canceling…' : 'Cancel run'}
            </Button>
          ) : null}
          {actions.retry ? (
            <Button size="sm" variant="outline" disabled={busy || blocked !== null} onClick={startRetry}>
              Retry failed rows
            </Button>
          ) : null}
          {actions.rollback ? (
            <Button
              size="sm"
              variant="outline"
              className="text-destructive"
              disabled={busy || blocked !== null}
              onClick={() => {
                setError(null)
                setDialog('rollback')
              }}
            >
              Roll back
            </Button>
          ) : null}
        </div>
      </header>

      {error && dialog === null ? <ErrorNotice error={error} fallback="The action failed." /> : null}
      {run.errorMessage ? (
        <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive">
          {run.errorMessage}
        </p>
      ) : null}

      {report ? <DryRunReport report={report} /> : null}
      {run.kind !== 'dry_run' && run.totals ? <RunTotalsLine run={run} /> : null}
      {!report ? <RunStepsTable runId={run.id} steps={steps} /> : null}

      {children.length > 0 ? (
        <section aria-label="Retries and rollbacks" className="flex flex-col gap-1">
          <h4 className="text-xs font-medium text-muted-foreground">Retries and rollbacks</h4>
          <ul className="flex flex-col gap-1">
            {children.map((child) => (
              <li key={child.id} className="flex flex-wrap items-center gap-2 text-sm">
                <button
                  type="button"
                  className="text-primary underline-offset-4 hover:underline"
                  onClick={() => onSelectRun(child.id)}
                >
                  {RUN_KIND_LABELS[child.kind]} {shortId(child.id)}
                </button>
                <Badge tone={runStatusTone(child.status)}>{RUN_STATUS_LABELS[child.status]}</Badge>
                <time dateTime={child.startedAt} className="text-xs text-muted-foreground">
                  {formatTimestamp(child.startedAt)}
                </time>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {dialog === 'retry' && production ? (
        <ConfirmActionDialog
          title={`Retry failed rows in ${production.label}?`}
          description="This loads only the rows that failed or were not processed in this run."
          requiredLabel={production.label}
          confirmText="Retry"
          busyText="Starting retry…"
          busy={busy}
          error={error}
          errorFallback="Could not start the retry."
          onConfirm={(typed) => void retry(typed)}
          onClose={() => setDialog(null)}
        />
      ) : null}
      {dialog === 'rollback' ? (
        <RollbackDialog
          runId={run.id}
          onStarted={(started) => {
            setDialog(null)
            onStarted(started)
          }}
          onClose={() => setDialog(null)}
        />
      ) : null}
    </article>
  )
}

function RunTotalsLine({ run }: { run: MigrationRun }) {
  const totals = run.totals
  if (!totals) return null
  const parts = [
    `${plural(totals.succeeded, 'row')} succeeded`,
    `${totals.failed.toLocaleString('en-US')} failed`,
  ]
  if (totals.unprocessed) parts.push(`${totals.unprocessed.toLocaleString('en-US')} unprocessed`)
  if (totals.skipped) parts.push(`${totals.skipped.toLocaleString('en-US')} skipped as already migrated`)
  if (totals.unmapped) parts.push(`${totals.unmapped.toLocaleString('en-US')} unmapped`)
  return <p className="text-sm">{parts.join(' · ')}</p>
}
