'use client'

import Link from 'next/link'
import { AskAiButton } from '@/components/assistant-panel'
import type { ReactNode } from 'react'
import { useState } from 'react'
import useSWR, { useSWRConfig } from 'swr'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { formatChangeCount, formatTimestamp } from '@/lib/deployment-types'
import { canConfirm } from '@/lib/deployments/confirm'
import {
  describeActionFailure,
  describeDeploymentSource,
  describeOutcome,
  formatErrorLocation,
  POLL_INTERVAL_MS,
  PRODUCTION_TEST_LEVEL_NOTE,
  productionBlocker,
  shouldPoll,
  TEST_LEVEL_LABEL,
  testLevelChoice,
  toActionFailure,
  VALIDATION_STATUS_LABEL,
  type ActionFailure,
} from '@/lib/deployments/review-view'
import type { ValidationCheck } from '@/lib/deployments/service'
import type { DeploymentResource } from '@/lib/deployments/view'
import type { ChangeComparison, FileComparisonStatus } from '@/lib/salesforce/compare'
import type { ComponentError, OrgSourceMode, TestFailure, TestLevel } from '@/lib/storage/types'
import { fetchJson } from '@/lib/fetch-json'
import { cn } from '@/lib/utils'
import { pendingApprovalBanner } from '@/lib/agent/activity'
import { formatTime } from '@/lib/agent/screen'
import { AgentActivityPanel } from './agent-activity-feed'
import { AgentBadge } from './agent-badge'
import { componentNameParts, type NamespaceFields } from '@/lib/changes/namespace-view'
import { anyHistoryOrigin, withLive } from '@/lib/org-history/comparison-view'
import { ChangeDiffView } from './change-diff-view'
import {
  CompareLiveButton,
  ComparisonVersionsDisclosure,
  OriginChips,
  type ComparisonSide,
} from './comparison-history'
import { ComponentName } from './component-name'
import { NO_VERSION_HISTORY_NOTICE } from './metadata-source-dialog'
import { InstalledSelectionWarning, ManagedPackageChip } from './namespace-controls'
import { StatusIndicator } from './status-indicator'
import { usePolledSWR } from './use-polled-swr'

const DEPLOYMENTS_ENDPOINT = '/api/deployments'
const DASHBOARD_PATH = '/dashboard'
const STEP_STATE_LABEL = {
  pending: 'Pending',
  active: 'Running',
  done: 'Done',
  failed: 'Failed',
  canceled: 'Canceled',
} as const

const FILE_STATUS_LABEL: Record<FileComparisonStatus, string> = {
  added: 'new',
  modified: 'modified',
  unchanged: 'unchanged',
  removed: 'only in target',
}

type DeploymentResponse = {
  deployment: DeploymentResource
}

type DiffResponse = {
  comparisons: ChangeComparison[]
}

type PendingAction = 'validate' | 'deploy' | 'cancel'

type DeploymentReviewScreenProps = {
  deploymentId: string
  orgSource: OrgSourceMode
}

function describeDiffStatus(status: ChangeComparison['status'], targetLabel: string): string {
  switch (status) {
    case 'new':
      return `New in ${targetLabel}`
    case 'modified':
      return `Differs in ${targetLabel}`
    case 'unchanged':
      return `Same in ${targetLabel}`
    case 'could-not-compare':
      return 'Could not compare'
  }
}

function MetadataItem({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-sm">{children}</dd>
    </div>
  )
}

function ComponentErrorList({ errors }: { errors: ComponentError[] }) {
  if (errors.length === 0) return null
  return (
    <div className="flex flex-col gap-2">
      <h3 className="text-sm font-medium">Component errors ({errors.length})</h3>
      <ul className="divide-y rounded-lg border">
        {errors.map((error, index) => {
          const location = formatErrorLocation(error)
          return (
            <li key={`${error.component}-${index}`} className="flex flex-col gap-0.5 px-4 py-3">
              <span className="text-sm font-medium">
                {error.component || 'Deployment'}
                {error.type ? <span className="text-muted-foreground"> · {error.type}</span> : null}
              </span>
              {location ? <span className="font-mono text-xs text-muted-foreground">{location}</span> : null}
              <span className="text-xs text-destructive">{error.problem}</span>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

function TestFailureList({ failures }: { failures: TestFailure[] }) {
  if (failures.length === 0) return null
  return (
    <div className="flex flex-col gap-2">
      <h3 className="text-sm font-medium">Test failures ({failures.length})</h3>
      <ul className="divide-y rounded-lg border">
        {failures.map((failure, index) => (
          <li key={`${failure.className}.${failure.methodName}-${index}`} className="flex flex-col gap-0.5 px-4 py-3">
            <span className="font-mono text-sm">
              {failure.className}.{failure.methodName}
            </span>
            <span className="text-xs text-destructive">{failure.message}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}

function FailureAlert({ failure }: { failure: ActionFailure }) {
  return (
    <div role="alert" className="flex flex-col gap-1 text-sm text-destructive">
      {describeActionFailure(failure).map((line) => (
        <p key={line}>{line}</p>
      ))}
      {failure.loginCommands.map((command) => (
        <code key={command} className="w-fit rounded bg-muted px-2 py-1 font-mono text-xs text-foreground">
          {command}
        </code>
      ))}
    </div>
  )
}

async function readFailure(response: Response, fallback: string): Promise<{ failure: ActionFailure; body: unknown }> {
  const body: unknown = await response.json().catch(() => null)
  return { failure: toActionFailure(body, fallback), body }
}

function readChecks(body: unknown): ValidationCheck[] | null {
  if (typeof body === 'object' && body !== null && 'checks' in body && Array.isArray(body.checks)) {
    return body.checks as ValidationCheck[]
  }
  return null
}

function deploymentRefreshInterval(latest: DeploymentResponse | undefined): number {
  return shouldPoll(latest?.deployment) ? POLL_INTERVAL_MS : 0
}

export function DeploymentReviewScreen({ deploymentId, orgSource }: DeploymentReviewScreenProps) {
  const { mutate } = useSWRConfig()
  const deploymentKey = `${DEPLOYMENTS_ENDPOINT}/${deploymentId}`

  // Reload every few seconds while the deployment or its validation runs (Req 10.4, 10.5).
  const { data, error, mutate: mutateDeployment } = usePolledSWR<DeploymentResponse>(
    deploymentKey,
    fetchJson<DeploymentResponse>,
    deploymentRefreshInterval,
  )
  const deployment = data?.deployment

  // "Compare live" retrieves every side and ignores the tracked history (R11.5).
  const [compareLive, setCompareLive] = useState(false)
  const { data: diffData, isLoading: isLoadingDiffs } = useSWR<DiffResponse>(
    deployment ? withLive(`${deploymentKey}/diff`, compareLive) : null,
    fetchJson<DiffResponse>,
    { revalidateOnFocus: false },
  )
  const diffById = new Map((diffData?.comparisons ?? []).map((diff) => [diff.changeId, diff]))
  const showCompareLive = compareLive || anyHistoryOrigin((diffData?.comparisons ?? []).map((diff) => diff.origins))

  const [checks, setChecks] = useState<ValidationCheck[] | null>(null)
  const [pendingAction, setPendingAction] = useState<PendingAction | null>(null)
  const [actionFailure, setActionFailure] = useState<ActionFailure | null>(null)
  const [chosenTestLevel, setChosenTestLevel] = useState<TestLevel | null>(null)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [typedLabel, setTypedLabel] = useState('')
  const [cancelRequested, setCancelRequested] = useState(false)

  const status = deployment?.status
  const isDraft = status === 'draft'
  const isRunnable = isDraft || status === 'queued'
  const isRunning = status === 'running'
  const sourceLabel = deployment?.sourceLabel ?? ''
  const sourceDescription = describeDeploymentSource(deployment?.source)
  const targetLabel = deployment?.targetLabel ?? ''
  // Project and promotion sources are read from files, so only an org source has tracked history.
  const sourceSide: ComparisonSide = {
    envId: deployment && (deployment.source?.kind ?? 'org') === 'org' ? deployment.sourceEnvId : null,
    label: sourceDescription ?? sourceLabel,
  }
  const targetSide: ComparisonSide = { envId: deployment?.targetEnvId ?? null, label: targetLabel }
  const isProduction = deployment?.targetOrgType === 'production'
  const levelChoice = testLevelChoice(deployment?.targetOrgType ?? 'sandbox')
  const testLevel = levelChoice.fixed ? levelChoice.defaultLevel : (chosenTestLevel ?? levelChoice.defaultLevel)
  const validation = deployment?.validation
  const validationRunning = validation?.status === 'running'
  const blocker = deployment ? productionBlocker(deployment) : null
  const hasChanges = (deployment?.changes.length ?? 0) > 0
  const canDeploy =
    isRunnable && hasChanges && !validationRunning && blocker === null && pendingAction === null

  const footerSummary = validationRunning
    ? 'Validation is running in the target org…'
    : blocker
      ? blocker.message
      : validation?.status === 'failed'
        ? 'The last validation failed. Fix the errors and validate again.'
        : validation?.status === 'succeeded'
          ? 'Validation passed. Ready to deploy.'
          : isProduction
            ? 'Validate before deploying to production.'
            : 'Validate first, or deploy directly.'

  async function refreshAfter(body?: unknown) {
    const next =
      typeof body === 'object' && body !== null && 'deployment' in body
        ? (body as DeploymentResponse).deployment
        : null
    if (next) await mutateDeployment({ deployment: next }, { revalidate: true })
    else await mutateDeployment()
  }

  async function handleValidate() {
    setPendingAction('validate')
    setActionFailure(null)
    try {
      const response = await fetch(`${deploymentKey}/validate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(levelChoice.fixed ? {} : { testLevel }),
      })
      if (!response.ok) {
        const { failure, body } = await readFailure(response, 'Could not validate this deployment.')
        setChecks(readChecks(body))
        // checks_failed lists failing checks; show other failures as an alert.
        setActionFailure(failure.code === 'checks_failed' ? null : failure)
        await refreshAfter(body)
        return
      }
      const body: unknown = await response.json()
      setChecks(readChecks(body))
      await refreshAfter(body)
    } finally {
      setPendingAction(null)
    }
  }

  async function startDeployment(confirmLabel: string | null) {
    setPendingAction('deploy')
    setActionFailure(null)
    try {
      if (isDraft) {
        const queued = await fetch(`${deploymentKey}/queue`, { method: 'POST' })
        if (!queued.ok) {
          const { failure } = await readFailure(queued, 'Could not queue this deployment.')
          setActionFailure(failure)
          await mutateDeployment()
          return false
        }
      }

      const started = await fetch(`${deploymentKey}/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          confirmLabel === null ? { testLevel } : { confirmLabel },
        ),
      })
      if (!started.ok) {
        // A refused start keeps the deployment queued (Req 11.5).
        const { failure, body } = await readFailure(started, 'Could not start this deployment.')
        setActionFailure(failure)
        await refreshAfter(body)
        return false
      }
      const body: unknown = await started.json()
      setCancelRequested(false)
      await refreshAfter(body)
      await mutate(DEPLOYMENTS_ENDPOINT)
      return true
    } finally {
      setPendingAction(null)
    }
  }

  function handleDeploy() {
    if (isProduction) {
      setTypedLabel('')
      setActionFailure(null)
      setConfirmOpen(true)
      return
    }
    void startDeployment(null)
  }

  async function handleConfirm() {
    if (!canConfirm(typedLabel, targetLabel)) return
    const started = await startDeployment(typedLabel)
    if (started) setConfirmOpen(false)
  }

  async function handleCancel() {
    setPendingAction('cancel')
    setActionFailure(null)
    try {
      const response = await fetch(`${deploymentKey}/cancel`, { method: 'POST' })
      if (!response.ok) {
        const { failure, body } = await readFailure(response, 'Could not cancel this deployment.')
        setActionFailure(failure)
        await refreshAfter(body)
        return
      }
      setCancelRequested(true)
      await refreshAfter(await response.json().catch(() => null))
    } finally {
      setPendingAction(null)
    }
  }

  const outcome = deployment ? describeOutcome(deployment.status) : null
  const showProgress = status === 'running' || status === 'succeeded' || status === 'failed' || status === 'canceled'
  const confirmMismatch = typedLabel !== '' && !canConfirm(typedLabel, targetLabel)
  const approvalBanner = pendingApprovalBanner(deployment?.approval)

  return (
    <div className="flex min-h-screen flex-col">
      <header className="border-b">
        <div className="mx-auto flex w-full max-w-5xl flex-col gap-3 px-6 py-6 md:px-10">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <Link
              href={DASHBOARD_PATH}
              className="w-fit text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
            >
              ← All deployments
            </Link>
            {isDraft ? (
              <Link
                href={`/deployments/${deploymentId}`}
                className="w-fit text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
              >
                Edit selection
              </Link>
            ) : null}
            <AskAiButton />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-col gap-1">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-xl font-semibold tracking-tight">
                  {deployment?.name ?? 'Review deployment'}
                </h1>
                <AgentBadge startedBy={deployment?.startedBy} />
              </div>
              {deployment ? (
                <p className="font-mono text-xs text-muted-foreground">
                  {sourceDescription ?? sourceLabel} → {targetLabel}
                </p>
              ) : null}
            </div>
            {deployment ? <StatusIndicator status={deployment.status} /> : null}
          </div>
        </div>
      </header>

      <main
        aria-label="Deployment review"
        className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-10 px-6 py-8 md:px-10"
      >
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            Could not load this deployment.
          </p>
        ) : null}
        {!deployment && !error ? (
          <p className="text-sm text-muted-foreground">Loading deployment…</p>
        ) : null}

        {deployment ? (
          <>
            {approvalBanner ? (
              <div
                role="status"
                className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-500/40 bg-amber-500/5 p-4 text-sm"
              >
                <p>
                  {approvalBanner.message}{' '}
                  <span className="text-muted-foreground">Expires {formatTime(approvalBanner.expiresAt)}.</span>
                </p>
                <Link href={approvalBanner.href} className="font-medium underline underline-offset-4">
                  Review the approval request
                </Link>
              </div>
            ) : null}

            {!isRunnable ? (
              <p className="text-sm text-muted-foreground">
                This deployment is {deployment.status}. Its details are read-only.
              </p>
            ) : null}

            <section aria-labelledby="metadata-heading" className="flex flex-col gap-4">
              <h2 id="metadata-heading" className="text-sm font-medium text-muted-foreground">
                Metadata
              </h2>
              <dl className="grid grid-cols-1 gap-x-8 gap-y-4 rounded-lg border p-4 sm:grid-cols-2 lg:grid-cols-3">
                <MetadataItem label="Source">{sourceDescription ?? sourceLabel}</MetadataItem>
                <MetadataItem label="Target">
                  {targetLabel}
                  {isProduction ? <span className="text-muted-foreground"> (production)</span> : null}
                </MetadataItem>
                <MetadataItem label="Status">
                  <StatusIndicator status={deployment.status} />
                </MetadataItem>
                <MetadataItem label="Created">{formatTimestamp(deployment.createdAt)}</MetadataItem>
                <MetadataItem label="Started">{formatTimestamp(deployment.startedAt)}</MetadataItem>
                <MetadataItem label="Finished">{formatTimestamp(deployment.finishedAt)}</MetadataItem>
              </dl>
            </section>

            <section aria-labelledby="changes-heading" className="flex flex-col gap-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 id="changes-heading" className="text-sm font-medium text-muted-foreground">
                  {formatChangeCount(deployment.changes.length)} selected
                </h2>
                {showCompareLive ? (
                  <CompareLiveButton live={compareLive} onLiveChange={setCompareLive} disabled={isLoadingDiffs} />
                ) : null}
              </div>
              {sourceDescription ? (
                <p className="text-xs text-muted-foreground">
                  Comparing the files of {sourceDescription} on disk with the current versions in {targetLabel}.
                </p>
              ) : orgSource === 'cli' ? (
                <p className="text-xs text-muted-foreground">
                  Comparing the current versions in {sourceLabel} and {targetLabel}.
                  {showCompareLive ? null : ` ${NO_VERSION_HISTORY_NOTICE}`}
                </p>
              ) : null}
              <InstalledSelectionWarning
                count={
                  deployment.changes.filter((change) => (change as NamespaceFields).installed === true).length
                }
              />
              {deployment.changes.length === 0 ? (
                <p className="text-sm text-muted-foreground">No changes selected yet.</p>
              ) : (
                <ul className="divide-y rounded-lg border">
                  {deployment.changes.map((change) => {
                    const diff = diffById.get(change.id)
                    return (
                      <li key={change.id} className="flex flex-col gap-3 px-4 py-3">
                        <div className="flex flex-wrap items-center justify-between gap-4">
                          <span className="flex min-w-0 flex-col gap-0.5">
                            <span className="flex min-w-0 items-center gap-2">
                              <ComponentName
                                {...componentNameParts(change)}
                                nameClassName="text-sm font-medium"
                              />
                              {(change as NamespaceFields).installed === true ? <ManagedPackageChip /> : null}
                            </span>
                            <span className="truncate text-xs text-muted-foreground">
                              {change.type} · Modified {formatTimestamp(change.lastModified)}
                            </span>
                          </span>
                          <span className="flex shrink-0 flex-wrap items-center gap-4 text-xs text-muted-foreground">
                            <span>{change.modifiedBy}</span>
                            <span
                              className={cn(
                                'font-medium text-foreground',
                                diff?.status === 'could-not-compare' && 'text-destructive',
                              )}
                            >
                              {diff
                                ? describeDiffStatus(diff.status, targetLabel)
                                : isLoadingDiffs
                                  ? 'Comparing…'
                                  : 'No comparison available'}
                            </span>
                          </span>
                        </div>
                        {diff?.origins ? (
                          <OriginChips origins={diff.origins} sourceLabel={sourceSide.label} targetLabel={targetLabel} />
                        ) : null}
                        {diff?.status === 'could-not-compare' ? (
                          <p className="text-xs text-destructive">{diff.message}</p>
                        ) : null}
                        {diff?.files.map((file) => (
                          <div key={file.path} className="flex flex-col gap-1">
                            <span className="font-mono text-xs text-muted-foreground">
                              {file.path} ({FILE_STATUS_LABEL[file.status]})
                            </span>
                            {file.status !== 'unchanged' && file.lines.length > 0 ? (
                              <ChangeDiffView lines={file.lines} />
                            ) : null}
                          </div>
                        ))}
                        {diff ? (
                          <ComparisonVersionsDisclosure comparison={diff} source={sourceSide} target={targetSide} />
                        ) : null}
                      </li>
                    )
                  })}
                </ul>
              )}
            </section>

            {checks || (validation && validation.status !== 'none') ? (
              <section aria-labelledby="validation-heading" className="flex flex-col gap-4">
                <h2 id="validation-heading" className="text-sm font-medium text-muted-foreground">
                  Validation
                </h2>
                {checks ? (
                  <ul className="divide-y rounded-lg border">
                    {checks.map((check) => (
                      <li key={check.id} className="flex items-start justify-between gap-4 px-4 py-3">
                        <span className="flex min-w-0 flex-col gap-0.5">
                          <span className="text-sm font-medium">{check.label}</span>
                          <span className="text-xs text-muted-foreground">{check.detail}</span>
                        </span>
                        <span
                          className={cn(
                            'shrink-0 text-xs font-medium',
                            check.passed ? 'text-foreground' : 'text-destructive',
                          )}
                        >
                          {check.passed ? 'Passed' : 'Failed'}
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : null}
                {validation && validation.status !== 'none' ? (
                  <dl className="grid grid-cols-1 gap-x-8 gap-y-4 rounded-lg border p-4 sm:grid-cols-3">
                    <MetadataItem label="Result">
                      <span
                        aria-live="polite"
                        className={cn(validation.status === 'failed' && 'text-destructive')}
                      >
                        {VALIDATION_STATUS_LABEL[validation.status]}
                      </span>
                    </MetadataItem>
                    <MetadataItem label="Test level">
                      {validation.testLevel ? TEST_LEVEL_LABEL[validation.testLevel] : '—'}
                    </MetadataItem>
                    <MetadataItem label="Finished">{formatTimestamp(validation.finishedAt)}</MetadataItem>
                  </dl>
                ) : null}
                {validation ? (
                  <>
                    <ComponentErrorList errors={validation.errors} />
                    <TestFailureList failures={validation.testFailures} />
                  </>
                ) : null}
              </section>
            ) : null}

            {showProgress ? (
              <section aria-labelledby="progress-heading" className="flex flex-col gap-4">
                <h2 id="progress-heading" className="text-sm font-medium text-muted-foreground">
                  Run progress
                </h2>
                <ol className="divide-y rounded-lg border" aria-live="polite">
                  {deployment.steps.map((step) => (
                    <li
                      key={step.label}
                      aria-current={step.state === 'active' ? 'step' : undefined}
                      className="flex items-center justify-between gap-4 px-4 py-3 text-sm"
                    >
                      <span
                        className={cn(
                          step.state === 'pending' && 'text-muted-foreground/60',
                          step.state === 'active' && 'font-medium',
                          step.state === 'failed' && 'text-destructive',
                        )}
                      >
                        {step.label}
                      </span>
                      <span
                        className={cn(
                          'text-xs text-muted-foreground',
                          step.state === 'failed' && 'text-destructive',
                        )}
                      >
                        {STEP_STATE_LABEL[step.state]}
                      </span>
                    </li>
                  ))}
                </ol>
                {outcome ? (
                  <div className="flex flex-col gap-4">
                    <div role="status" className="flex flex-col gap-1">
                      <h3 className="text-sm font-medium">{outcome}</h3>
                      {deployment.failureMessage ? (
                        <p className="text-sm text-destructive">{deployment.failureMessage}</p>
                      ) : null}
                    </div>
                    <ComponentErrorList errors={deployment.errors} />
                    <TestFailureList failures={deployment.testFailures} />
                  </div>
                ) : null}
              </section>
            ) : null}

            <AgentActivityPanel relatedId={deploymentId} />
          </>
        ) : null}
      </main>

      {deployment && (isRunnable || isRunning) ? (
        <footer className="sticky bottom-0 border-t bg-background">
          <div className="mx-auto flex w-full max-w-5xl flex-col gap-3 px-6 py-4 md:px-10">
            {actionFailure && !confirmOpen ? <FailureAlert failure={actionFailure} /> : null}
            {isRunnable ? (
              <div className="flex flex-col gap-1">
                <label htmlFor="test-level" className="text-xs text-muted-foreground">
                  Test level
                </label>
                {levelChoice.fixed ? (
                  <p id="test-level" className="text-sm">
                    {TEST_LEVEL_LABEL[levelChoice.defaultLevel]}{' '}
                    <span className="text-xs text-muted-foreground">{PRODUCTION_TEST_LEVEL_NOTE}</span>
                  </p>
                ) : (
                  <select
                    id="test-level"
                    value={testLevel}
                    disabled={pendingAction !== null}
                    onChange={(event) => setChosenTestLevel(event.target.value as TestLevel)}
                    className="h-8 w-fit rounded-md border bg-background px-2 text-sm"
                  >
                    {levelChoice.levels.map((level) => (
                      <option key={level} value={level}>
                        {TEST_LEVEL_LABEL[level]}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            ) : null}
            <div className="flex flex-wrap items-center justify-between gap-4">
              <p className="text-sm" aria-live="polite">
                {isRunning
                  ? cancelRequested
                    ? 'Cancel requested. Waiting for the Salesforce CLI to confirm.'
                    : 'Deployment is running. Progress updates every few seconds.'
                  : footerSummary}
              </p>
              <div className="flex gap-2">
                {isRunning ? (
                  <Button
                    variant="destructive"
                    disabled={pendingAction !== null || cancelRequested}
                    onClick={handleCancel}
                  >
                    {pendingAction === 'cancel' ? 'Canceling…' : 'Cancel deployment'}
                  </Button>
                ) : (
                  <>
                    <Button
                      variant="outline"
                      disabled={pendingAction !== null || validationRunning || !hasChanges}
                      onClick={handleValidate}
                    >
                      {pendingAction === 'validate' || validationRunning ? 'Validating…' : 'Validate'}
                    </Button>
                    <Button disabled={!canDeploy} onClick={handleDeploy}>
                      {pendingAction === 'deploy' ? 'Deploying…' : `Deploy to ${targetLabel}`}
                    </Button>
                  </>
                )}
              </div>
            </div>
          </div>
        </footer>
      ) : null}

      {deployment && confirmOpen ? (
        <Dialog open onOpenChange={(open) => (open ? undefined : setConfirmOpen(false))}>
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>Deploy to {targetLabel}?</DialogTitle>
              <DialogDescription>
                This deploys {formatChangeCount(deployment.changes.length)} from {sourceLabel} to the
                production org {targetLabel} with {TEST_LEVEL_LABEL.RunLocalTests.toLowerCase()}. Type{' '}
                <strong className="font-mono text-foreground">{targetLabel}</strong> to confirm.
              </DialogDescription>
            </DialogHeader>
            <form
              className="flex flex-col gap-2"
              onSubmit={(event) => {
                event.preventDefault()
                void handleConfirm()
              }}
            >
              <label htmlFor="confirm-label" className="text-xs text-muted-foreground">
                Target environment label
              </label>
              <input
                id="confirm-label"
                autoComplete="off"
                autoFocus
                value={typedLabel}
                onChange={(event) => setTypedLabel(event.target.value)}
                aria-invalid={confirmMismatch}
                className="h-8 rounded-md border bg-background px-2 font-mono text-sm"
              />
              {confirmMismatch ? (
                <p className="text-xs text-muted-foreground">
                  The label must match {targetLabel} exactly, including capitals and spaces.
                </p>
              ) : null}
              {actionFailure ? <FailureAlert failure={actionFailure} /> : null}
              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => setConfirmOpen(false)}>
                  Keep queued
                </Button>
                <Button
                  type="submit"
                  variant="destructive"
                  disabled={!canConfirm(typedLabel, targetLabel) || pendingAction !== null}
                >
                  {pendingAction === 'deploy' ? 'Deploying…' : `Deploy to ${targetLabel}`}
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      ) : null}
    </div>
  )
}
