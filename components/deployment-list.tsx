import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { Button } from '@/components/ui/button'
import {
  formatChangeCount,
  type DeploymentStatus,
  type StepState,
} from '@/lib/deployment-types'
import { describeDeploymentSource } from '@/lib/deployments/review-view'
import type { DeploymentResource } from '@/lib/deployments/view'
import { environmentLabel, type EnvironmentLabel } from '@/lib/environments/pipeline'
import type { EnvironmentWithStatus } from '@/lib/environments/registry'
import { AgentBadge } from './agent-badge'
import { StatusIndicator } from './status-indicator'

type DeploymentListProps = {
  deployments: DeploymentResource[]
  /** Active Environments, or null while they load. Used to mark removed ones (Req 6.10). */
  environments: readonly EnvironmentWithStatus[] | null
  isStarting: boolean
  onStart: (id: string) => void
  emptyMessage?: string
}

const selectionPath = (id: string) => `/deployments/${id}`
const reviewPath = (id: string) => `/deployments/${id}/review`

/** Statuses that have a job to look at: in progress or finished. */
function hasStarted(status: DeploymentStatus): boolean {
  return (
    status === 'running' ||
    status === 'succeeded' ||
    status === 'failed' ||
    status === 'canceled'
  )
}

const STEP_CLASS: Record<StepState, string> = {
  pending: 'text-muted-foreground/60',
  active: 'font-medium text-foreground',
  done: 'text-muted-foreground',
  failed: 'font-medium text-destructive',
  canceled: 'text-muted-foreground line-through',
}

const STEP_PREFIX: Record<StepState, string | null> = {
  pending: null,
  active: null,
  done: '✓ ',
  failed: '✕ ',
  canceled: null,
}

function EnvironmentName({ label, removed, snapshotLabel }: EnvironmentLabel) {
  if (!removed) return <>{label}</>
  return (
    <span className="italic" title={snapshotLabel ? `Saved as ${snapshotLabel}` : undefined}>
      {label}
      {snapshotLabel ? ` (${snapshotLabel})` : null}
    </span>
  )
}

export function DeploymentList({
  deployments,
  environments,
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
        const sourceDescription = describeDeploymentSource(deployment.source)
        const nameHref =
          isDraft && !hasSelection ? selectionPath(deployment.id) : reviewPath(deployment.id)

        return (
          <li key={deployment.id} className="flex flex-col gap-3 p-4">
            <div className="flex items-start justify-between gap-4">
              <div className="flex min-w-0 flex-col gap-1">
                <div className="flex min-w-0 items-center gap-2">
                  <p className="truncate text-sm font-medium">
                    <Link
                      href={nameHref}
                      className="underline-offset-4 hover:underline"
                    >
                      {deployment.name}
                    </Link>
                  </p>
                  <AgentBadge startedBy={deployment.startedBy} />
                </div>
                <p className="truncate font-mono text-xs text-muted-foreground">
                  {sourceDescription ? (
                    <span data-testid="deployment-source">{sourceDescription}</span>
                  ) : (
                    <EnvironmentName
                      {...environmentLabel(deployment.sourceEnvId, deployment.sourceLabel, environments)}
                    />
                  )}{' '}
                  →{' '}
                  <EnvironmentName
                    {...environmentLabel(deployment.targetEnvId, deployment.targetLabel, environments)}
                  />{' '}
                  ·{' '}
                  {hasSelection
                    ? formatChangeCount(deployment.changes.length)
                    : 'No changes selected'}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-3">
                <StatusIndicator status={deployment.displayStatus} />
                {deployment.displayStatus === 'awaiting_approval' && deployment.approval ? (
                  <Link
                    href={deployment.approval.address}
                    className="text-xs font-medium text-amber-700 underline underline-offset-4"
                  >
                    Open approval
                  </Link>
                ) : null}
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
                {hasStarted(deployment.status) ? (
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

            {hasStarted(deployment.status) ? (
              <ol className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
                {deployment.steps.map((step) => (
                  <li
                    key={step.label}
                    aria-current={step.state === 'active' ? 'step' : undefined}
                    className={STEP_CLASS[step.state]}
                  >
                    {STEP_PREFIX[step.state]}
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
