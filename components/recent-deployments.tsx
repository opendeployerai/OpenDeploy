'use client'

import Link from 'next/link'
import useSWR from 'swr'
import {
  CircleCheck,
  CircleDashed,
  CircleSlash,
  CircleX,
  Clock,
  LoaderCircle,
  ShieldAlert,
  type LucideIcon,
} from 'lucide-react'
import { formatChangeCount } from '@/lib/deployment-types'
import { describeDeploymentSource } from '@/lib/deployments/review-view'
import {
  DEPLOYMENT_DISPLAY_STATUS_LABELS,
  type DeploymentDisplayStatus,
  type DeploymentResource,
} from '@/lib/deployments/view'
import { environmentLabel } from '@/lib/environments/pipeline'
import { fetchJson } from '@/lib/fetch-json'
import { formatRelativeTime } from '@/lib/format-relative-time'
import { cn } from '@/lib/utils'
import { useEnvironments } from './use-environments'

const DEPLOYMENTS_ENDPOINT = '/api/deployments'
const RECENT_LIMIT = 5
const ACTIVE_POLL_INTERVAL_MS = 2000

const STATUS_ICON: Record<DeploymentDisplayStatus, { icon: LucideIcon; className: string }> = {
  draft: { icon: CircleDashed, className: 'text-muted-foreground' },
  queued: { icon: Clock, className: 'text-muted-foreground' },
  awaiting_approval: { icon: ShieldAlert, className: 'text-amber-600' },
  running: { icon: LoaderCircle, className: 'animate-spin text-primary' },
  succeeded: { icon: CircleCheck, className: 'text-emerald-600' },
  failed: { icon: CircleX, className: 'text-red-600' },
  canceled: { icon: CircleSlash, className: 'text-muted-foreground' },
}

type DeploymentsResponse = { deployments: DeploymentResource[] }

/** When the deployment last changed: finished, else started, else created. */
function lastActivity(deployment: DeploymentResource): string {
  return deployment.finishedAt ?? deployment.startedAt ?? deployment.createdAt
}

/** The newest deployments, for the dashboard. */
export function RecentDeployments() {
  const { data, error, isLoading } = useSWR<DeploymentsResponse>(DEPLOYMENTS_ENDPOINT, fetchJson<DeploymentsResponse>, {
    refreshInterval: (latest) =>
      latest?.deployments.some((deployment) => deployment.status === 'running') ? ACTIVE_POLL_INTERVAL_MS : 0,
  })
  const { environments } = useEnvironments()
  const recent = [...(data?.deployments ?? [])]
    .sort((a, b) => lastActivity(b).localeCompare(lastActivity(a)))
    .slice(0, RECENT_LIMIT)

  return (
    <section aria-labelledby="recent-deployments-heading" className="rounded-xl border bg-card shadow-xs">
      <div className="flex items-center justify-between gap-4 px-5 pt-4 pb-2">
        <h2 id="recent-deployments-heading" className="text-sm font-medium text-muted-foreground">
          Recent deployments
        </h2>
        <Link href="/deployments" className="text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline">
          View all
        </Link>
      </div>
      {error ? (
        <p role="alert" className="px-5 pb-4 text-sm text-destructive">
          Could not load deployments.
        </p>
      ) : isLoading ? (
        <p className="px-5 pb-4 text-sm text-muted-foreground">Loading…</p>
      ) : recent.length === 0 ? (
        <p className="px-5 pb-4 text-sm text-muted-foreground">No deployments yet. Start one with New deployment.</p>
      ) : (
        <ul className="pb-2">
          {recent.map((deployment) => {
            const status = STATUS_ICON[deployment.displayStatus]
            const Icon = status.icon
            const source =
              describeDeploymentSource(deployment.source) ??
              environmentLabel(deployment.sourceEnvId, deployment.sourceLabel, environments).label
            const target = environmentLabel(deployment.targetEnvId, deployment.targetLabel, environments).label
            const href =
              deployment.status === 'draft' && deployment.changes.length === 0
                ? `/deployments/${deployment.id}`
                : `/deployments/${deployment.id}/review`
            return (
              <li key={deployment.id}>
                <Link
                  href={href}
                  className="flex items-start justify-between gap-4 px-5 py-3 transition-colors hover:bg-accent/50"
                >
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <span className="truncate text-sm font-medium">{deployment.name}</span>
                    <span className="truncate font-mono text-xs text-muted-foreground">
                      {source} to {target} · {formatChangeCount(deployment.changes.length)}
                    </span>
                  </div>
                  <div className="flex shrink-0 flex-col items-end gap-0.5">
                    <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                      <Icon aria-hidden className={cn('size-3.5', status.className)} />
                      {DEPLOYMENT_DISPLAY_STATUS_LABELS[deployment.displayStatus]}
                    </span>
                    <time dateTime={lastActivity(deployment)} className="text-xs text-muted-foreground/80">
                      {formatRelativeTime(lastActivity(deployment))}
                    </time>
                  </div>
                </Link>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
