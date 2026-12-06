import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { Button } from '@/components/ui/button'
import {
  formatChangeCount,
  getEnvironmentLabel,
  type DeploymentView,
} from '@/lib/deployment-types'
import { StatusIndicator } from './status-indicator'

type DeploymentListProps = {
  deployments: DeploymentView[]
  isStarting: boolean
  onStart: (id: string) => void
  emptyMessage?: string
}

const selectionPath = (id: string) => `/deployments/${id}`
const reviewPath = (id: string) => `/deployments/${id}/review`

export function DeploymentList({
  deployments,
  isStarting,
  onStart,
  emptyMessage = 'No deployments yet.',
}: DeploymentListProps) {
  const router = useRouter()

  if (deployments.length === 0) {
    return <p className="text-sm text-muted-foreground">{emptyMessage}</p>
  }

  return (
    <ul className="divide-y rounded-lg border">
      {deployments.map((deployment) => {
        const isDraft = deployment.status === 'draft'
        const hasSelection = deployment.changes.length > 0
        const nameHref =
          isDraft && !hasSelection ? selectionPath(deployment.id) : reviewPath(deployment.id)

        return (
          <li key={deployment.id} className="flex flex-col gap-3 p-4">
            <div className="flex items-start justify-between gap-4">
              <div className="flex min-w-0 flex-col gap-1">
                <p className="truncate text-sm font-medium">
                  <Link
                    href={nameHref}
                    className="underline-offset-4 hover:underline"
                  >
                    {deployment.name}
                  </Link>
                </p>
                <p className="truncate font-mono text-xs text-muted-foreground">
                  {getEnvironmentLabel(deployment.source)} →{' '}
                  {getEnvironmentLabel(deployment.target)} ·{' '}
                  {hasSelection
                    ? formatChangeCount(deployment.changes.length)
                    : 'No changes selected'}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-3">
                <StatusIndicator status={deployment.status} />
                {isDraft ? (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() =>
                      router.push(hasSelection ? reviewPath(deployment.id) : selectionPath(deployment.id))
                    }
                  >
                    {hasSelection ? 'Review' : 'Select changes'}
                  </Button>
                ) : null}
                {deployment.status === 'queued' ? (
                  <>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => router.push(reviewPath(deployment.id))}
                    >
                      Review
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={isStarting}
                      onClick={() => onStart(deployment.id)}
                    >
                      Deploy
                    </Button>
                  </>
                ) : null}
                {deployment.status === 'running' || deployment.status === 'succeeded' ? (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => router.push(reviewPath(deployment.id))}
                  >
                    View
                  </Button>
                ) : null}
              </div>
            </div>

            {deployment.status === 'running' || deployment.status === 'succeeded' ? (
              <ol className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
                {deployment.steps.map((step) => (
                  <li
                    key={step.label}
                    aria-current={step.state === 'active' ? 'step' : undefined}
                    className={
                      step.state === 'pending'
                        ? 'text-muted-foreground/60'
                        : step.state === 'active'
                          ? 'font-medium text-foreground'
                          : 'text-muted-foreground'
                    }
                  >
                    {step.state === 'done' ? '✓ ' : null}
                    {step.label}
                  </li>
                ))}
              </ol>
            ) : null}
          </li>
        )
      })}
    </ul>
  )
}
