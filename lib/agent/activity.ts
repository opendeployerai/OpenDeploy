// Agent activity feed and panels (R25.6, R25.7): pure helpers the client
// components use. The entries come from GET /api/agent/activity, already
// redacted and with summaries of at most 500 characters.

import type { ApprovalEvent, AuditEntry, AuditOutcome } from '@/mcp/audit'
import type { DeploymentApprovalView } from '@/lib/deployments/view'

export const ACTIVITY_ENDPOINT = '/api/agent/activity'
export const ACTIVITY_PAGE_SIZE = 50
/** The panels on a deployment or Promotion show a shorter first page. */
export const ACTIVITY_PANEL_PAGE_SIZE = 20

/** An Agent_Activity_Log entry as the route returns it. */
export type ActivityEntry = AuditEntry

export type ActivityPage = { items: ActivityEntry[]; nextCursor: string | null }

/** The filters the feed offers. Empty strings mean "any". Dates are `YYYY-MM-DD`. */
export type ActivityFilters = {
  client: string
  tool: string
  outcome: '' | AuditOutcome
  since: string
  until: string
}

export const EMPTY_ACTIVITY_FILTERS: ActivityFilters = { client: '', tool: '', outcome: '', since: '', until: '' }

export type ActivityQuery = Partial<ActivityFilters> & {
  relatedId?: string
  cursor?: string | null
  limit?: number
}

const QUERY_KEYS = ['client', 'tool', 'outcome', 'since', 'until', 'relatedId', 'cursor'] as const

/** The route URL for a filter set: blank values are left out, the rest trimmed. */
export function activityUrl(query: ActivityQuery): string {
  const params = new URLSearchParams()
  for (const key of QUERY_KEYS) {
    const value = query[key]?.trim()
    if (value) params.set(key, value)
  }
  if (query.limit !== undefined) params.set('limit', String(query.limit))
  const text = params.toString()
  return text ? `${ACTIVITY_ENDPOINT}?${text}` : ACTIVITY_ENDPOINT
}

/**
 * The `useSWRInfinite` key for page `index`: the first page has no cursor, each
 * later page uses the previous page's `nextCursor`, and there is no page after
 * one whose `nextCursor` is null.
 */
export function activityPageKey(query: Omit<ActivityQuery, 'cursor'>) {
  return (index: number, previous: ActivityPage | null): string | null => {
    if (index === 0) return activityUrl(query)
    if (!previous || previous.nextCursor === null) return null
    return activityUrl({ ...query, cursor: previous.nextCursor })
  }
}

/** A message when `until` is before `since`, else null. Both are `YYYY-MM-DD` or empty. */
export function dateRangeError(filters: Pick<ActivityFilters, 'since' | 'until'>): string | null {
  if (filters.since && filters.until && filters.until < filters.since) {
    return 'The end date is before the start date.'
  }
  return null
}

export const OUTCOME_LABELS: Record<AuditOutcome, string> = {
  ok: 'OK',
  error: 'Error',
  denied: 'Denied',
  replayed: 'Replayed',
}

export const OUTCOME_OPTIONS: { value: '' | AuditOutcome; label: string }[] = [
  { value: '', label: 'Any outcome' },
  { value: 'ok', label: OUTCOME_LABELS.ok },
  { value: 'error', label: OUTCOME_LABELS.error },
  { value: 'denied', label: OUTCOME_LABELS.denied },
  { value: 'replayed', label: OUTCOME_LABELS.replayed },
]

const APPROVAL_EVENT_LABELS: Record<ApprovalEvent, string> = {
  created: 'Approval requested',
  approved: 'Approval approved',
  rejected: 'Approval rejected',
  expired: 'Approval expired',
  invalidated: 'Approval invalidated',
  canceled: 'Approval canceled',
  failed_to_start: 'Approved deployment failed to start',
}

/** The tool name for a tool call, or the approval event in words. */
export function activityEventLabel(entry: Pick<ActivityEntry, 'kind' | 'toolName' | 'approvalEvent'>): string {
  if (entry.kind === 'approval') {
    return entry.approvalEvent ? APPROVAL_EVENT_LABELS[entry.approvalEvent] : 'Approval event'
  }
  return entry.toolName ?? 'Unknown tool'
}

/**
 * Who acted: the Client_Identity with its version, or, for an approval event
 * with no client, the web app or OpenDeployer itself.
 */
export function activityClientLabel(
  entry: Pick<ActivityEntry, 'clientName' | 'clientVersion' | 'channel'>,
): string {
  if (entry.clientName) return entry.clientVersion ? `${entry.clientName} ${entry.clientVersion}` : entry.clientName
  if (entry.channel === 'ui') return 'You, in OpenDeployer'
  if (entry.channel === 'system') return 'OpenDeployer'
  return 'Unknown client'
}

/** The banner the review screen shows while an Approval_Request for the deployment is pending, else null. */
export function pendingApprovalBanner(
  approval: Pick<DeploymentApprovalView, 'status' | 'address' | 'expiresAt'> | null | undefined,
): { message: string; href: string; expiresAt: string } | null {
  if (!approval || approval.status !== 'pending') return null
  return {
    message: 'An agent asked to deploy this to production. It waits for your approval.',
    href: approval.address,
    expiresAt: approval.expiresAt,
  }
}
