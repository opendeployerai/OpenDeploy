'use client'

import { useState } from 'react'
import useSWR from 'swr'
import { Button } from '@/components/ui/button'
import type { DeploymentResource } from '@/lib/deployments/view'
import { fetchJson, readErrorMessage } from '@/lib/fetch-json'
import { DeploymentList } from './deployment-list'
import { NewDeploymentDialog } from './new-deployment-dialog'
import { PipelineBoard } from './pipeline-board'
import { useEnvironments } from './use-environments'

const DEPLOYMENTS_ENDPOINT = '/api/deployments'
const ACTIVE_POLL_INTERVAL_MS = 1000

type DeploymentsResponse = {
  deployments: DeploymentResource[]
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
  const { data, error, mutate } = useSWR<DeploymentsResponse>(
    DEPLOYMENTS_ENDPOINT,
    fetchJson<DeploymentsResponse>,
    {
      refreshInterval: (latest) =>
        latest?.deployments.some((deployment) => deployment.status === 'running')
          ? ACTIVE_POLL_INTERVAL_MS
          : 0,
    },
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
