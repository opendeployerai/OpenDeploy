'use client'

import Link from 'next/link'
import type { CSSProperties } from 'react'
import { formatChangeCount } from '@/lib/deployment-types'
import type { DeploymentResource } from '@/lib/deployments/view'
import {
  buildPipelineColumns,
  environmentLabel,
  unavailableReason,
} from '@/lib/environments/pipeline'
import { OrgDetailStatus } from './org-detail-status'
import { StatusIndicator } from './status-indicator'
import { ENVIRONMENT_SETTINGS_PATH, useEnvironments } from './use-environments'

type PipelineBoardProps = {
  deployments: DeploymentResource[]
}

/** Deployments into `environmentId` shown as `awaiting_approval` (R7.4), in id order. */
export function awaitingApprovalInto(
  environmentId: string,
  deployments: readonly DeploymentResource[],
): DeploymentResource[] {
  return deployments
    .filter((d) => d.targetEnvId === environmentId && d.displayStatus === 'awaiting_approval')
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

/** A column's waiting deployments: the derived status with a link to each approval. */
export function AwaitingApprovalList({ deployments }: { deployments: readonly DeploymentResource[] }) {
  if (deployments.length === 0) return null
  return (
    <ul className="flex flex-col gap-1">
      {deployments.map((deployment) => (
        <li key={deployment.id} className="flex min-w-0 items-center gap-2 text-xs">
          <StatusIndicator status={deployment.displayStatus} />
          {deployment.approval ? (
            <Link
              href={deployment.approval.address}
              className="truncate text-amber-700 underline underline-offset-4"
            >
              {deployment.name}
            </Link>
          ) : (
            <span className="truncate">{deployment.name}</span>
          )}
        </li>
      ))}
    </ul>
  )
}

export function PipelineBoard({ deployments }: PipelineBoardProps) {
  const { environments, view, refresh } = useEnvironments()

  return (
    <section aria-labelledby="pipeline-heading" className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="pipeline-heading" className="text-sm font-medium text-muted-foreground">
          Pipeline
        </h2>
        {view.kind !== 'error' ? <OrgDetailStatus view={view} onRefresh={refresh} label="environments" /> : null}
      </div>

      {view.kind === 'error' ? (
        <OrgDetailStatus view={view} onRefresh={refresh} label="environments" />
      ) : environments === null ? (
        <p className="text-sm text-muted-foreground">Loading environments…</p>
      ) : environments.length === 0 ? (
        <div className="flex flex-col gap-2 rounded-lg border border-dashed p-6 text-sm">
          <p className="font-medium">No environments saved</p>
          <p className="text-muted-foreground">
            Save the authorized orgs you deploy between to build the pipeline.
          </p>
          <Link
            href={ENVIRONMENT_SETTINGS_PATH}
            className="w-fit underline underline-offset-4"
          >
            Set up environments
          </Link>
        </div>
      ) : (
        <ol
          style={{ '--pipeline-columns': environments.length } as CSSProperties}
          className="grid grid-cols-1 gap-px overflow-hidden rounded-lg border bg-border sm:[grid-template-columns:repeat(var(--pipeline-columns),minmax(0,1fr))]"
        >
          {buildPipelineColumns(environments, deployments).map(({ environment, latest }) => {
            const reason = unavailableReason(environment.availability)
            return (
              <li key={environment.id} className="flex min-w-0 flex-col gap-2 bg-card p-4">
                <span className="truncate text-xs font-medium uppercase tracking-wide text-muted-foreground">
                  {environment.label}
                </span>
                {reason ? (
                  <span className="text-xs text-destructive">Unavailable: {reason}</span>
                ) : null}
                <AwaitingApprovalList deployments={awaitingApprovalInto(environment.id, deployments)} />
                {latest ? (
                  <>
                    <span className="truncate text-sm font-medium text-card-foreground">
                      {latest.name}
                    </span>
                    <span className="truncate text-xs text-muted-foreground">
                      {formatChangeCount(latest.changes.length)} from{' '}
                      {environmentLabel(latest.sourceEnvId, latest.sourceLabel, environments).label}
                    </span>
                  </>
                ) : (
                  <span className="text-sm text-muted-foreground">Nothing deployed</span>
                )}
              </li>
            )
          })}
        </ol>
      )}
    </section>
  )
}
