'use client'

import Link from 'next/link'
import { useId, useState, type FormEvent, type ReactNode } from 'react'
import useSWR from 'swr'
import { Button } from '@/components/ui/button'
import { formatRequestTime, useNow } from '@/components/approvals-inbox'
import {
  APPROVALS_PATH,
  APPROVALS_REFRESH_MS,
  APPROVAL_KIND_LABEL,
  APPROVAL_STATUS_LABEL,
  TEST_LEVEL_LABEL,
  approvalActionFailure,
  approvalEndpoint,
  approveEndpoint,
  countdownText,
  rejectEndpoint,
  requestedByText,
  type ApprovalActionFailure,
} from '@/lib/approvals/screen'
import type { ApprovalDetailView, ApprovalView } from '@/lib/approvals/view'
import { canConfirm } from '@/lib/deployments/confirm'
import { requestJson } from '@/lib/environments/settings-view'

const INPUT_CLASS =
  'h-8 w-full max-w-sm rounded-md border bg-background px-3 text-sm text-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/50 aria-invalid:border-destructive'

type DetailResponse = { approval: ApprovalDetailView }

function fetchDetail(url: string): Promise<DetailResponse> {
  return requestJson<DetailResponse>(url, { cache: 'no-store' }, 'Could not load the approval request.')
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

type Outcome = { kind: 'approved' | 'rejected' } | { kind: 'failed'; failure: ApprovalActionFailure<ApprovalView> }

async function postAction(url: string, body: unknown, fallback: string): Promise<Outcome | null> {
  const response = await fetch(url, {
    method: 'POST',
    cache: 'no-store',
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const json: unknown = await response.json().catch(() => null)
  if (response.ok) return null
  return { kind: 'failed', failure: approvalActionFailure<ApprovalView>(response.status, json, fallback) }
}

/**
 * One Approval_Request (R25.3, R25.4): what the agent asked to deploy, the
 * comparison link, the validation and test level, quick deploy eligibility,
 * and for a promotion its User_Stories and Promotion_Branch. Approve stays
 * disabled until the typed label matches the target label exactly (R7.7).
 */
export function ApprovalDetail({ id }: { id: string }) {
  const query = useSWR<DetailResponse>(approvalEndpoint(id), fetchDetail, {
    refreshInterval: APPROVALS_REFRESH_MS,
    revalidateOnFocus: true,
  })
  const approval = query.data?.approval ?? null
  const now = useNow()
  const inputId = useId()
  const [typed, setTyped] = useState('')
  const [busy, setBusy] = useState(false)
  const [confirmingReject, setConfirmingReject] = useState(false)
  const [outcome, setOutcome] = useState<Outcome | null>(null)

  const pending = approval?.status === 'pending'
  const labelMatches = approval ? canConfirm(typed, approval.targetLabel) : false

  async function run(action: 'approve' | 'reject') {
    setBusy(true)
    setOutcome(null)
    try {
      const failed =
        action === 'approve'
          ? await postAction(approveEndpoint(id), { typedLabel: typed }, 'Could not approve the request.')
          : await postAction(rejectEndpoint(id), undefined, 'Could not reject the request.')
      setOutcome(failed ?? { kind: action === 'approve' ? 'approved' : 'rejected' })
      if (!failed) setTyped('')
    } catch (caught) {
      setOutcome({
        kind: 'failed',
        failure: {
          mismatch: false,
          code: null,
          message: errorMessage(caught, `Could not ${action} the request.`),
          reasons: [],
          approval: null,
        },
      })
    } finally {
      setBusy(false)
      setConfirmingReject(false)
      await query.mutate()
    }
  }

  function onApprove(event: FormEvent) {
    event.preventDefault()
    if (!labelMatches || busy) return
    void run('approve')
  }

  return (
    <div className="flex min-h-screen flex-col">
      <header className="border-b">
        <div className="mx-auto flex w-full max-w-5xl flex-col gap-3 px-6 py-6 md:px-10">
          <Link
            href={APPROVALS_PATH}
            className="w-fit text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
          >
            ← All approvals
          </Link>
          <div className="flex flex-col gap-1">
            <h1 className="text-xl font-semibold tracking-tight">
              {approval ? `${APPROVAL_KIND_LABEL[approval.kind]} to ${approval.targetLabel}` : 'Approval request'}
            </h1>
            {approval ? (
              <p className="text-sm text-muted-foreground">
                {APPROVAL_STATUS_LABEL[approval.status]} · Requested by {requestedByText(approval.requestedBy)} at{' '}
                <time dateTime={approval.requestedAt}>{formatRequestTime(approval.requestedAt)}</time>
                {pending ? ` · ${countdownText(approval.expiresAt, now)}` : null}
              </p>
            ) : null}
          </div>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-8 px-6 py-8 md:px-10">
        {query.error ? (
          <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm text-destructive">
            {errorMessage(query.error, 'Could not load the approval request.')}
          </p>
        ) : null}
        {query.isLoading && !approval ? <p className="text-sm text-muted-foreground">Loading approval request…</p> : null}

        {outcome?.kind === 'approved' ? (
          <p role="status" className="rounded-lg border border-emerald-500/40 bg-emerald-500/10 p-4 text-sm">
            Approved. The deployment started.
          </p>
        ) : null}
        {outcome?.kind === 'rejected' ? (
          <p role="status" className="rounded-lg border p-4 text-sm">
            Rejected. The deployment stays queued and the agent is told it was rejected.
          </p>
        ) : null}
        {outcome?.kind === 'failed' ? (
          <div role="alert" className="rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm text-destructive">
            <p>{outcome.failure.message}</p>
            {outcome.failure.reasons.length > 0 ? (
              <ul className="mt-2 list-disc pl-5">
                {outcome.failure.reasons.map((reason) => (
                  <li key={reason}>{reason}</li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}

        {approval ? (
          <>
            {approval.status !== 'pending' && approval.failureReasons.length > 0 ? (
              <Section title="Why it did not start">
                <ul className="list-disc pl-5 text-sm">
                  {approval.failureReasons.map((reason) => (
                    <li key={reason}>{reason}</li>
                  ))}
                </ul>
              </Section>
            ) : null}
            {approval.invalidatedBy ? (
              <p className="text-sm text-muted-foreground">
                The request was invalidated because the {approval.invalidatedBy.replace(/_/g, ' ')} changed.
              </p>
            ) : null}

            <Section title="Deployment">
              {approval.deployment ? (
                <dl className="grid grid-cols-[max-content_1fr] gap-x-6 gap-y-1 text-sm">
                  <dt className="text-muted-foreground">Name</dt>
                  <dd>{approval.deployment.name}</dd>
                  <dt className="text-muted-foreground">Source</dt>
                  <dd>{approval.deployment.sourceLabel}</dd>
                  <dt className="text-muted-foreground">Target</dt>
                  <dd>{approval.targetLabel}</dd>
                  <dt className="text-muted-foreground">Test level</dt>
                  <dd>{TEST_LEVEL_LABEL[approval.testLevel]}</dd>
                  <dt className="text-muted-foreground">Quick deploy</dt>
                  <dd>{approval.quickDeployEligible ? 'Applies: the validation can be reused.' : 'Does not apply.'}</dd>
                </dl>
              ) : (
                <p className="text-sm text-muted-foreground">The deployment no longer exists.</p>
              )}
              {approval.comparisonPath ? (
                <Link href={approval.comparisonPath} className="w-fit text-sm underline underline-offset-4">
                  Compare the changes with {approval.targetLabel}
                </Link>
              ) : null}
            </Section>

            <Section title={`Selected changes (${approval.changes.length})`}>
              {approval.changes.length === 0 ? (
                <p className="text-sm text-muted-foreground">No changes are selected.</p>
              ) : (
                <ul className="flex flex-col gap-1 text-sm">
                  {approval.changes.map((change) => (
                    <li key={change.id} className="flex flex-wrap gap-2">
                      <span className="text-muted-foreground">{change.type}</span>
                      <span className="font-mono text-xs leading-5">{change.name}</span>
                      {change.kind === 'deleted' ? <span className="text-destructive">deleted</span> : null}
                    </li>
                  ))}
                </ul>
              )}
            </Section>

            <Section title="Validation">
              {approval.validation ? (
                <div className="flex flex-col gap-2 text-sm">
                  <p>
                    Status: {approval.validation.status}
                    {approval.validation.testLevel ? ` · ${TEST_LEVEL_LABEL[approval.validation.testLevel]}` : ''}
                    {approval.validation.finishedAt
                      ? ` · finished ${formatRequestTime(approval.validation.finishedAt)}`
                      : ''}
                  </p>
                  {!approval.validation.matchesApproval ? (
                    <p className="text-muted-foreground">
                      This is not the validation the approval was requested with.
                    </p>
                  ) : null}
                  {approval.validation.errors.length > 0 ? (
                    <ul className="list-disc pl-5 text-destructive">
                      {approval.validation.errors.map((err, index) => (
                        <li key={`${err.component}-${index}`}>
                          {err.type} {err.component}: {err.problem}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  {approval.validation.testFailures.length > 0 ? (
                    <ul className="list-disc pl-5 text-destructive">
                      {approval.validation.testFailures.map((failure, index) => (
                        <li key={`${failure.className}.${failure.methodName}-${index}`}>
                          {failure.className}.{failure.methodName}: {failure.message}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              ) : (
                <p className="text-sm text-muted-foreground">No validation has run for this deployment.</p>
              )}
            </Section>

            {approval.promotion ? (
              <Section title="Promotion">
                <dl className="grid grid-cols-[max-content_1fr] gap-x-6 gap-y-1 text-sm">
                  <dt className="text-muted-foreground">Project</dt>
                  <dd>
                    <Link href={approval.promotion.pipelinePath} className="underline underline-offset-4">
                      {approval.promotion.projectLabel}
                    </Link>
                  </dd>
                  <dt className="text-muted-foreground">Promotion branch</dt>
                  <dd className="font-mono text-xs leading-5">
                    {approval.promotion.branch ?? 'No longer exists'} @ {approval.promotion.branchCommit.slice(0, 12)}
                  </dd>
                </dl>
                {approval.promotion.stories.length > 0 ? (
                  <ul className="list-disc pl-5 text-sm">
                    {approval.promotion.stories.map((story) => (
                      <li key={story.id}>{story.title}</li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-sm text-muted-foreground">No user stories are included.</p>
                )}
              </Section>
            ) : null}

            {pending ? (
              <Section title="Decision">
                <form onSubmit={onApprove} className="flex flex-col gap-3">
                  <label htmlFor={inputId} className="text-sm">
                    Type <strong className="font-mono">{approval.targetLabel}</strong> to approve.
                  </label>
                  <input
                    id={inputId}
                    className={INPUT_CLASS}
                    value={typed}
                    autoComplete="off"
                    spellCheck={false}
                    aria-invalid={outcome?.kind === 'failed' && outcome.failure.mismatch ? true : undefined}
                    onChange={(event) => setTyped(event.target.value)}
                  />
                  <div className="flex flex-wrap items-center gap-3">
                    <Button type="submit" disabled={!labelMatches || busy}>
                      Approve
                    </Button>
                    {confirmingReject ? (
                      <>
                        <span className="text-sm">Reject this request? The deployment stays queued.</span>
                        <Button type="button" variant="destructive" disabled={busy} onClick={() => void run('reject')}>
                          Confirm reject
                        </Button>
                        <Button type="button" variant="outline" disabled={busy} onClick={() => setConfirmingReject(false)}>
                          Cancel
                        </Button>
                      </>
                    ) : (
                      <Button type="button" variant="outline" disabled={busy} onClick={() => setConfirmingReject(true)}>
                        Reject
                      </Button>
                    )}
                  </div>
                </form>
              </Section>
            ) : null}
          </>
        ) : null}
      </main>
    </div>
  )
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-sm font-semibold">{title}</h2>
      {children}
    </section>
  )
}
