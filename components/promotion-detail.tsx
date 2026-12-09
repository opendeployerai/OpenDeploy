'use client'

import Link from 'next/link'
import { useId, useState, type FormEvent, type ReactNode } from 'react'
import useSWR from 'swr'
import { AgentActivityPanel } from '@/components/agent-activity-feed'
import { AgentBadge } from '@/components/agent-badge'
import { Button } from '@/components/ui/button'
import { requestJson } from '@/lib/environments/settings-view'
import type { PipelineRunDetail, PromotionListItem } from '@/lib/pipeline/runs'
import {
  postPromotionAction,
  projectApi,
  promotionActions,
  promotionApi,
  promotionStateLabel,
  RUN_STATUS_LABELS,
  typedLabelMatches,
  type PromotionConflictView,
  type StepOutcome,
} from '@/lib/pipeline/pipeline-view'
import { cn } from '@/lib/utils'

const APPROVALS_PATH = '/approvals'

const MERGE_RESULT_LABELS = { merged: 'Merged', conflict: 'Conflict', already_contained: 'Already contained' } as const

/** Run view for one promotion: merge results, validation, deployment, environment branch merge, and step log (R15.5). */
export function PromotionDetail({
  projectId,
  promotion,
  destLabel,
  production,
  onChanged,
  onClose,
}: {
  projectId: string
  promotion: PromotionListItem
  /** The destination Environment label the user types to confirm a production deploy. */
  destLabel: string | null
  production: boolean
  onChanged: () => void
  onClose: () => void
}) {
  const runKey = promotion.latestRunId
    ? `${projectApi(projectId)}/runs/${encodeURIComponent(promotion.latestRunId)}?state=${promotion.state}`
    : null
  const { data, mutate } = useSWR<PipelineRunDetail>(runKey, (url: string) =>
    requestJson<PipelineRunDetail>(url, {}, 'Could not load the run.'),
  )
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [conflicts, setConflicts] = useState<PromotionConflictView[]>([])

  async function act(action: string, payload?: unknown): Promise<StepOutcome> {
    setBusy(true)
    setError(null)
    const outcome = await postPromotionAction(
      (url, init) => fetch(url, init),
      promotionApi(projectId, promotion.id, action),
      payload,
      `Could not ${action} the promotion.`,
    )
    setBusy(false)
    setConflicts(outcome.conflicts)
    // A 409 that carries the promotion (conflict, blocked merge) is a state change, not just an error.
    if (!outcome.ok && outcome.error) setError(outcome.error)
    onChanged()
    await mutate()
    return outcome
  }

  return (
    <PromotionDetailView
      promotion={promotion}
      detail={data ?? null}
      destLabel={destLabel}
      production={production}
      busy={busy}
      error={error}
      conflicts={conflicts}
      onAct={act}
      onClose={onClose}
      activity={<AgentActivityPanel relatedId={promotion.id} />}
    />
  )
}

/** The presentational part of the run view. */
export function PromotionDetailView({
  promotion,
  detail,
  destLabel,
  production,
  busy,
  error,
  conflicts,
  onAct,
  onClose,
  activity,
}: {
  promotion: PromotionListItem
  detail: PipelineRunDetail | null
  destLabel: string | null
  production: boolean
  busy: boolean
  error: string | null
  conflicts: readonly PromotionConflictView[]
  onAct: (action: string, payload?: unknown) => Promise<unknown>
  onClose: () => void
  /** The Agent activity panel for this Promotion (R25.7). */
  activity?: ReactNode
}) {
  const actions = promotionActions(promotion.state)
  const run = detail?.run ?? null
  // Derived from a pending Approval_Request bound to the promotion (R7.5); actions stay keyed on the stored state.
  const awaitingApproval = (run?.status ?? promotion.latestRunStatus) === 'awaiting_approval'
  return (
    <section aria-label={`Promotion ${promotion.id}`} className="flex flex-col gap-4 rounded-lg border p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex flex-col gap-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold">
              {promotion.id}
              {promotion.isBackPromotion ? ' (back-promotion)' : ''}
            </h3>
            <AgentBadge startedBy={promotion.startedBy} />
          </div>
          <p className="font-mono text-xs text-muted-foreground">{promotion.branch}</p>
          <p className="text-xs text-muted-foreground">Stories: {promotion.storyIds.join(', ')}</p>
        </div>
        <div className="flex items-center gap-2">
          <span className="rounded-md border px-2 py-0.5 text-xs font-medium">{promotionStateLabel(promotion.state)}</span>
          <Button variant="ghost" size="sm" onClick={onClose}>
            Close
          </Button>
        </div>
      </div>

      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}

      {awaitingApproval ? (
        <p role="status" className="rounded-md border border-amber-500/50 bg-amber-500/5 p-3 text-sm text-amber-800">
          An agent asked to deploy this promotion to production. It waits for your approval.{' '}
          <Link href={APPROVALS_PATH} className="font-medium underline underline-offset-4">
            Review the approval
          </Link>
        </p>
      ) : null}

      {promotion.state === 'conflict' || conflicts.length > 0 ? <ConflictList conflicts={conflicts} branch={promotion.branch} /> : null}
      {promotion.state === 'blocked_merge' ? (
        <p role="alert" className="text-sm text-destructive">
          Deployed, but the environment branch was not updated. Merge {promotion.branch} into it yourself.
        </p>
      ) : null}

      <div className="flex flex-wrap gap-2">
        {actions.validate ? (
          <Button size="sm" disabled={busy} onClick={() => onAct('validate')}>
            Validate
          </Button>
        ) : null}
        {actions.retry ? (
          <Button size="sm" disabled={busy} onClick={() => onAct('retry')}>
            Retry
          </Button>
        ) : null}
        {actions.sync ? (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => onAct('sync')}>
            Refresh status
          </Button>
        ) : null}
        {actions.cancel ? (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => onAct('cancel')}>
            Cancel promotion
          </Button>
        ) : null}
      </div>

      {actions.confirm ? (
        <ConfirmForm
          destLabel={destLabel}
          production={production}
          disabled={busy}
          onConfirm={(typedLabel) => onAct('confirm', { typedLabel })}
        />
      ) : null}

      {run ? <RunSummary detail={detail!} /> : <p className="text-sm text-muted-foreground">No run recorded yet.</p>}

      {activity}
    </section>
  )
}

function ConflictList({ conflicts, branch }: { conflicts: readonly PromotionConflictView[]; branch: string }) {
  return (
    <div role="alert" className="flex flex-col gap-1 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm">
      <p className="font-medium text-destructive">A feature branch conflicts with {branch}.</p>
      <p className="text-xs text-muted-foreground">
        Resolve the conflict on {branch} in your own checkout, commit it, then choose Retry. Only branches not yet merged are
        merged again.
      </p>
      {conflicts.map((conflict) => (
        <div key={conflict.storyId} className="text-xs">
          <span className="font-medium">{conflict.storyId}</span>
          {conflict.files.length > 0 ? (
            <ul className="ml-4 list-disc font-mono">
              {conflict.files.map((file) => (
                <li key={file}>{file}</li>
              ))}
            </ul>
          ) : null}
        </div>
      ))}
    </div>
  )
}

/** The typed-label confirmation for a production destination (R14.5). */
export function ConfirmForm({
  destLabel,
  production,
  disabled,
  onConfirm,
}: {
  destLabel: string | null
  production: boolean
  disabled: boolean
  onConfirm: (typedLabel: string) => void
}) {
  const inputId = useId()
  const [typed, setTyped] = useState('')
  const matches = typedLabelMatches(typed, destLabel)

  function submit(event: FormEvent) {
    event.preventDefault()
    if (matches) onConfirm(typed)
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-2 rounded-lg border p-3">
      <label htmlFor={inputId} className="text-sm">
        {production ? 'This deploys to the production stage. ' : ''}
        Type <span className="font-mono font-medium">{destLabel ?? '(unknown)'}</span> to confirm.
      </label>
      <div className="flex flex-wrap gap-2">
        <input
          id={inputId}
          value={typed}
          autoComplete="off"
          onChange={(event) => setTyped(event.target.value)}
          className="h-8 w-full max-w-64 rounded-md border bg-background px-3 text-sm outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
        />
        <Button type="submit" size="sm" disabled={disabled || !matches}>
          Confirm and deploy
        </Button>
      </div>
    </form>
  )
}

function RunSummary({ detail }: { detail: PipelineRunDetail }) {
  const { run, deployment, logs } = detail
  return (
    <div className="flex flex-col gap-3">
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
        <dt className="text-muted-foreground">Run</dt>
        <dd>
          {run.id}:{' '}
          <span
            data-run-status={run.status}
            className={cn(run.status === 'awaiting_approval' && 'font-medium text-amber-700')}
          >
            {RUN_STATUS_LABELS[run.status]}
          </span>
        </dd>
        <dt className="text-muted-foreground">Validation</dt>
        <dd>{run.validationResult === null ? 'Not run' : run.validationResult === 'passed' ? 'Passed' : 'Failed'}</dd>
        <dt className="text-muted-foreground">Deployment</dt>
        <dd>
          {run.deploymentId ? (
            <Link href={`/deployments/${encodeURIComponent(run.deploymentId)}`} className="underline underline-offset-4">
              {run.deploymentId}
            </Link>
          ) : (
            'None yet'
          )}
          {deployment ? `: ${deployment.status}` : ''}
        </dd>
        <dt className="text-muted-foreground">Environment branch</dt>
        <dd>{run.envMergeResult === null ? 'Not merged' : run.envMergeResult === 'merged' ? 'Merged' : 'Conflict, not updated'}</dd>
      </dl>

      <div>
        <h4 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Feature branch merges</h4>
        {run.mergeResults.length === 0 ? (
          <p className="text-sm text-muted-foreground">No merges recorded.</p>
        ) : (
          <ul className="text-sm">
            {run.mergeResults.map((merge) => (
              <li key={merge.storyId} className={cn(merge.result === 'conflict' && 'text-destructive')}>
                {merge.storyId}: {MERGE_RESULT_LABELS[merge.result]}
              </li>
            ))}
          </ul>
        )}
      </div>

      <div>
        <h4 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Step log</h4>
        {logs.length === 0 ? (
          <p className="text-sm text-muted-foreground">No log lines.</p>
        ) : (
          <ol className="max-h-64 overflow-auto rounded-md border bg-muted/30 p-2 font-mono text-xs">
            {logs.map((line) => (
              <li key={line.seq} className={cn(line.level === 'error' && 'text-destructive', line.level === 'warn' && 'text-amber-600')}>
                [{line.step}] {line.message}
              </li>
            ))}
          </ol>
        )}
      </div>
    </div>
  )
}
