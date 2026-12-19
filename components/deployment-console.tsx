'use client'

import Link from 'next/link'
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import type { DeploymentResource } from '@/lib/deployments/view'
import { fetchJson, readErrorMessage } from '@/lib/fetch-json'
import { DeploymentList } from './deployment-list'
import { NewDeploymentDialog } from './new-deployment-dialog'
import { PipelineBoard } from './pipeline-board'
import { useEnvironments } from './use-environments'
import { usePolledSWR } from './use-polled-swr'

const DEPLOYMENTS_ENDPOINT = '/api/deployments'
const ACTIVE_POLL_INTERVAL_MS = 1000
const APPROVALS_PATH = '/approvals'

/** Deployments shown as `awaiting_approval` (queued with a pending Approval_Request, R7.4). */
export function awaitingApprovalDeployments(
  deployments: readonly DeploymentResource[],
): DeploymentResource[] {
  return deployments.filter((deployment) => deployment.displayStatus === 'awaiting_approval')
}

type DeploymentsResponse = {
  deployments: DeploymentResource[]
}

/** Polls the list every second while any deployment is running. */
function deploymentsRefreshInterval(latest: DeploymentsResponse | undefined): number {
  return latest?.deployments.some((deployment) => deployment.status === 'running')
    ? ACTIVE_POLL_INTERVAL_MS
    : 0
}

type DeploymentFilter = 'all' | 'not-deployed'

const FILTER_OPTIONS: {
  value: DeploymentFilter
  label: string
  emptyMessage: string
}[] = [
  { value: 'all', label: 'All', emptyMessage: 'No deployments yet.' },
  {
    value: 'not-deployed',
    label: 'Not deployed',
    emptyMessage: 'No saved selections waiting to be deployed.',
  },
]

export function DeploymentConsole() {
  const { data, error, mutate } = usePolledSWR<DeploymentsResponse>(
    DEPLOYMENTS_ENDPOINT,
    fetchJson<DeploymentsResponse>,
    deploymentsRefreshInterval,
  )
  const { environments } = useEnvironments()
  const [isStarting, setIsStarting] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [filter, setFilter] = useState<DeploymentFilter>('all')

  const deployments = data?.deployments ?? []
  const visibleDeployments =
    filter === 'not-deployed'
      ? deployments.filter((deployment) => deployment.status === 'draft')
      : deployments
  const activeOption =
    FILTER_OPTIONS.find((option) => option.value === filter) ?? FILTER_OPTIONS[0]
  const awaitingApproval = awaitingApprovalDeployments(deployments)

  async function handleStart(id: string) {
    setIsStarting(true)
    setActionError(null)
    try {
      // Production targets also need a typed label; that dialog comes with the review screen update.
      const response = await fetch(`${DEPLOYMENTS_ENDPOINT}/${id}/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
      if (!response.ok) {
        setActionError(
          await readErrorMessage(response, 'Could not start the deployment.'),
        )
      }
      await mutate()
    } finally {
      setIsStarting(false)
    }
  }

  return (
    <div className="flex flex-col gap-12">
      <PipelineBoard deployments={deployments} />

      <section aria-labelledby="deployments-heading" className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <h2
            id="deployments-heading"
            className="text-sm font-medium text-muted-foreground"
          >
            Deployments
          </h2>
          <div className="flex flex-wrap items-center gap-3">
            <div
              role="group"
              aria-label="Filter deployments"
              className="flex gap-1 rounded-md border p-1"
            >
              {FILTER_OPTIONS.map((option) => (
                <Button
                  key={option.value}
                  size="sm"
                  variant={option.value === filter ? 'secondary' : 'ghost'}
                  aria-pressed={option.value === filter}
                  onClick={() => setFilter(option.value)}
                >
                  {option.label}
                </Button>
              ))}
            </div>
            <NewDeploymentDialog />
          </div>
        </div>

        {error ? (
          <p role="alert" className="text-sm text-destructive">
            Could not load deployments.
          </p>
        ) : null}
        {awaitingApproval.length > 0 ? (
          <p className="text-sm text-amber-700" data-testid="awaiting-approval-notice">
            {awaitingApproval.length === 1
              ? `${awaitingApproval[0].name} is waiting for production approval. `
              : `${awaitingApproval.length} deployments are waiting for production approval. `}
            <Link
              href={
                awaitingApproval.length === 1 && awaitingApproval[0].approval
                  ? awaitingApproval[0].approval.address
                  : APPROVALS_PATH
              }
              className="font-medium underline underline-offset-4"
            >
              Review approval{awaitingApproval.length === 1 ? '' : 's'}
            </Link>
          </p>
        ) : null}
        {actionError ? (
          <p role="alert" className="text-sm text-destructive">
            {actionError}
          </p>
        ) : null}

        <DeploymentList
          deployments={visibleDeployments}
          environments={environments}
          isStarting={isStarting}
          onStart={handleStart}
          emptyMessage={activeOption.emptyMessage}
        />
      </section>
    </div>
  )
}
