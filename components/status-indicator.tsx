import { cn } from '@/lib/utils'
import {
  DEPLOYMENT_DISPLAY_STATUS_LABELS,
  type DeploymentDisplayStatus,
} from '@/lib/deployments/view'

export const STATUS_DOT_CLASS: Record<DeploymentDisplayStatus, string> = {
  draft: 'border border-muted-foreground/60 bg-transparent',
  queued: 'bg-muted-foreground/40',
  // Derived, never stored: a queued deployment waiting on an Approval_Request (R7.4).
  awaiting_approval: 'bg-amber-500 ring-2 ring-amber-500/30',
  running: 'animate-pulse bg-foreground',
  succeeded: 'bg-emerald-600',
  failed: 'bg-red-600',
  canceled: 'border border-muted-foreground bg-transparent',
}

type StatusIndicatorProps = {
  /** The stored status or the derived display status (`displayStatus`). */
  status: DeploymentDisplayStatus
}

export function StatusIndicator({ status }: StatusIndicatorProps) {
  return (
    <span
      data-status={status}
      className={cn(
        'inline-flex items-center gap-2 text-xs',
        status === 'awaiting_approval' ? 'font-medium text-amber-700' : 'text-muted-foreground',
      )}
    >
      <span aria-hidden="true" className={cn('size-2 rounded-full', STATUS_DOT_CLASS[status])} />
      {DEPLOYMENT_DISPLAY_STATUS_LABELS[status]}
    </span>
  )
}
