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
import { ENVIRONMENT_SETTINGS_PATH, useEnvironments } from './use-environments'

type PipelineBoardProps = {
  deployments: DeploymentResource[]
}

export function PipelineBoard({ deployments }: PipelineBoardProps) {
  const { environments, error, isLoading } = useEnvironments()

  return (
    <section aria-labelledby="pipeline-heading" className="flex flex-col gap-4">
      <h2 id="pipeline-heading" className="text-sm font-medium text-muted-foreground">
        Pipeline
      </h2>

      {error ? (
        <p role="alert" className="text-sm text-destructive">
          Could not load environments. {error}
        </p>
      ) : isLoading || environments === null ? (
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
