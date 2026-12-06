import { cn } from '@/lib/utils'
import type { DeploymentStatus } from '@/lib/deployment-types'

const STATUS_LABEL: Record<DeploymentStatus, string> = {
  draft: 'Draft',
  queued: 'Queued',
  running: 'Running',
  succeeded: 'Succeeded',
}

const STATUS_DOT_CLASS: Record<DeploymentStatus, string> = {
  draft: 'border border-muted-foreground/60 bg-transparent',
  queued: 'bg-muted-foreground/40',
  running: 'animate-pulse bg-foreground',
  succeeded: 'bg-emerald-600',
}

type StatusIndicatorProps = {
  status: DeploymentStatus
}

export function StatusIndicator({ status }: StatusIndicatorProps) {
  return (
    <span className="inline-flex items-center gap-2 text-xs text-muted-foreground">
      <span aria-hidden="true" className={cn('size-2 rounded-full', STATUS_DOT_CLASS[status])} />
      {STATUS_LABEL[status]}
    </span>
  )
}
