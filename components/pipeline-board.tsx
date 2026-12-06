import {
  ENVIRONMENTS,
  formatChangeCount,
  getEnvironmentLabel,
  type DeploymentView,
} from '@/lib/deployment-types'

type PipelineBoardProps = {
  deployments: DeploymentView[]
}

export function PipelineBoard({ deployments }: PipelineBoardProps) {
  return (
    <section aria-labelledby="pipeline-heading" className="flex flex-col gap-4">
      <h2 id="pipeline-heading" className="text-sm font-medium text-muted-foreground">
        Pipeline
      </h2>

      <ol className="grid grid-cols-1 gap-px overflow-hidden rounded-lg border bg-border sm:grid-cols-4">
        {ENVIRONMENTS.map((environment) => {
          const latest = deployments.find(
            (deployment) =>
              deployment.target === environment.id &&
              deployment.status === 'succeeded',
          )

          return (
            <li key={environment.id} className="flex min-w-0 flex-col gap-2 bg-card p-4">
              <span className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                {environment.label}
              </span>
              {latest ? (
                <>
                  <span className="truncate text-sm font-medium text-card-foreground">
                    {latest.name}
                  </span>
                  <span className="truncate text-xs text-muted-foreground">
                    {formatChangeCount(latest.changes.length)} from{' '}
                    {getEnvironmentLabel(latest.source)}
                  </span>
                </>
              ) : (
                <span className="text-sm text-muted-foreground">Nothing deployed</span>
              )}
            </li>
          )
        })}
      </ol>
    </section>
  )
}
