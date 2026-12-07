'use client'

import Link from 'next/link'
import { AskAiButton } from '@/components/assistant-panel'
import { useRouter } from 'next/navigation'
import type { ReactNode } from 'react'
import { useState } from 'react'
import useSWR, { useSWRConfig } from 'swr'
import { Button } from '@/components/ui/button'
import type { ValidationResult } from '@/lib/deployment-validation'
import type { ChangeDiff, ChangeDiffStatus } from '@/lib/change-diff'
import {
  formatChangeCount,
  formatTimestamp,
  getEnvironmentLabel,
  type DeploymentView,
} from '@/lib/deployment-types'
import { fetchJson, readErrorMessage } from '@/lib/fetch-json'
import { cn } from '@/lib/utils'
import { ChangeDiffView } from './change-diff-view'
import { StatusIndicator } from './status-indicator'

const DEPLOYMENTS_ENDPOINT = '/api/deployments'
const DASHBOARD_PATH = '/dashboard'
const STEP_STATE_LABEL = {
  pending: 'Pending',
  active: 'Running',
  done: 'Done',
} as const

type DeploymentResponse = {
  deployment: DeploymentView
}

type DiffResponse = {
  diffs: ChangeDiff[]
}

type PendingAction = 'validate' | 'deploy'

type DeploymentReviewScreenProps = {
  deploymentId: string
}

function describeDiffStatus(status: ChangeDiffStatus, targetLabel: string): string {
  switch (status) {
    case 'new':
      return `New in ${targetLabel}`
    case 'modified':
      return `Differs in ${targetLabel}`
    case 'unchanged':
      return `Same in ${targetLabel}`
    case 'not-comparable':
      return 'No diff available'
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

export function DeploymentReviewScreen({ deploymentId }: DeploymentReviewScreenProps) {
  const router = useRouter()
  const { mutate } = useSWRConfig()
  const deploymentKey = `${DEPLOYMENTS_ENDPOINT}/${deploymentId}`

  const { data, error } = useSWR<DeploymentResponse>(
    deploymentKey,
    fetchJson<DeploymentResponse>,
  )
  const deployment = data?.deployment

  const { data: diffData, isLoading: isLoadingDiffs } = useSWR<DiffResponse>(
    deployment ? `${deploymentKey}/diff` : null,
    fetchJson<DiffResponse>,
  )
  const diffById = new Map((diffData?.diffs ?? []).map((diff) => [diff.id, diff]))

  const [validation, setValidation] = useState<ValidationResult | null>(null)
  const [pendingAction, setPendingAction] = useState<PendingAction | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)

  const isDraft = deployment?.status === 'draft'
  const isRunnable = isDraft || deployment?.status === 'queued'
  const canDeploy = isRunnable && validation?.ok === true && pendingAction === null
  const sourceLabel = deployment ? getEnvironmentLabel(deployment.source) : ''
  const targetLabel = deployment ? getEnvironmentLabel(deployment.target) : ''

  const validationSummary =
    validation === null
      ? 'Validate before deploying.'
      : validation.ok
        ? 'All checks passed. Ready to deploy.'
        : 'Some checks failed. Fix them before deploying.'

  async function handleValidate() {
    setPendingAction('validate')
    setActionError(null)
    try {
      const response = await fetch(`${deploymentKey}/validate`, { method: 'POST' })
      if (!response.ok) {
        setActionError(await readErrorMessage(response, 'Could not validate this deployment.'))
        return
      }
      setValidation((await response.json()) as ValidationResult)
    } finally {
      setPendingAction(null)
    }
  }

  async function handleDeploy() {
    setPendingAction('deploy')
    setActionError(null)
    try {
      if (isDraft) {
        const queued = await fetch(`${deploymentKey}/queue`, { method: 'POST' })
        if (!queued.ok) {
          setActionError(await readErrorMessage(queued, 'Could not queue this deployment.'))
          await mutate(deploymentKey)
          return
        }
      }

      const started = await fetch(`${deploymentKey}/run`, { method: 'POST' })
      if (!started.ok) {
        setActionError(await readErrorMessage(started, 'Could not start this deployment.'))
        await mutate(deploymentKey)
        return
      }

      await mutate(DEPLOYMENTS_ENDPOINT)
      router.push(DASHBOARD_PATH)
    } finally {
      setPendingAction(null)
    }
  }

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
              <h1 className="text-xl font-semibold tracking-tight">
                {deployment?.name ?? 'Review deployment'}
              </h1>
              {deployment ? (
                <p className="font-mono text-xs text-muted-foreground">
                  {sourceLabel} → {targetLabel}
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
                <MetadataItem label="Source">{sourceLabel}</MetadataItem>
                <MetadataItem label="Target">{targetLabel}</MetadataItem>
                <MetadataItem label="Status">
                  <StatusIndicator status={deployment.status} />
                </MetadataItem>
                <MetadataItem label="Created">{formatTimestamp(deployment.createdAt)}</MetadataItem>
                <MetadataItem label="Started">{formatTimestamp(deployment.startedAt)}</MetadataItem>
                <MetadataItem label="Finished">{formatTimestamp(deployment.finishedAt)}</MetadataItem>
              </dl>
            </section>

            <section aria-labelledby="changes-heading" className="flex flex-col gap-4">
              <h2 id="changes-heading" className="text-sm font-medium text-muted-foreground">
                {formatChangeCount(deployment.changes.length)} selected
              </h2>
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
                            <span className="truncate text-sm font-medium">{change.name}</span>
                            <span className="truncate text-xs text-muted-foreground">
                              {change.type} · Modified {formatTimestamp(change.lastModified)}
                            </span>
                          </span>
                          <span className="flex shrink-0 flex-wrap items-center gap-4 text-xs text-muted-foreground">
                            <span>{change.modifiedBy}</span>
                            <span className="font-medium text-foreground">
                              {diff
                                ? describeDiffStatus(diff.status, targetLabel)
                                : isLoadingDiffs
                                  ? 'Comparing…'
                                  : 'No diff available'}
                            </span>
                          </span>
                        </div>
                        {diff && diff.lines.length > 0 ? (
                          <ChangeDiffView lines={diff.lines} />
                        ) : null}
                      </li>
                    )
                  })}
                </ul>
              )}
            </section>

            {validation ? (
              <section aria-labelledby="validation-heading" className="flex flex-col gap-4">
                <h2 id="validation-heading" className="text-sm font-medium text-muted-foreground">
                  Validation
                </h2>
                <ul className="divide-y rounded-lg border">
                  {validation.checks.map((check) => (
                    <li
                      key={check.id}
                      className="flex items-start justify-between gap-4 px-4 py-3"
                    >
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
              </section>
            ) : null}

            {deployment.status === 'running' || deployment.status === 'succeeded' ? (
              <section aria-labelledby="progress-heading" className="flex flex-col gap-4">
                <h2 id="progress-heading" className="text-sm font-medium text-muted-foreground">
                  Run progress
                </h2>
                <ol className="divide-y rounded-lg border">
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
                        )}
                      >
                        {step.label}
                      </span>
                      <span className="text-xs text-muted-foreground">
                        {STEP_STATE_LABEL[step.state]}
                      </span>
                    </li>
                  ))}
                </ol>
              </section>
            ) : null}
          </>
        ) : null}
      </main>

      {deployment && isRunnable ? (
        <footer className="sticky bottom-0 border-t bg-background">
          <div className="mx-auto flex w-full max-w-5xl flex-col gap-2 px-6 py-4 md:px-10">
            {actionError ? (
              <p role="alert" className="text-sm text-destructive">
                {actionError}
              </p>
            ) : null}
            <div className="flex flex-wrap items-center justify-between gap-4">
              <p className="text-sm" aria-live="polite">
                {validationSummary}
              </p>
              <div className="flex gap-2">
                <Button
                  variant="outline"
                  disabled={pendingAction !== null}
                  onClick={handleValidate}
                >
                  {pendingAction === 'validate' ? 'Validating…' : 'Validate'}
                </Button>
                <Button disabled={!canDeploy} onClick={handleDeploy}>
                  {pendingAction === 'deploy' ? 'Deploying…' : `Deploy to ${targetLabel}`}
                </Button>
              </div>
            </div>
          </div>
        </footer>
      ) : null}
    </div>
  )
}
