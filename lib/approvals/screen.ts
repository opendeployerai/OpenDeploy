/**
 * Browser-safe helpers for the Approvals_Inbox, the approval detail screen,
 * and the header badge (design, "Approvals inbox" and "Header badge"). Pure
 * functions and constants only, so they can be tested without a DOM.
 */

import type { ApprovalKind, ApprovalStatus } from '../../mcp/approvals/service'

/** How often the header badge and the inbox refresh (R25.1). */
export const APPROVALS_REFRESH_MS = 10_000

/** How often the countdowns re-render. */
export const COUNTDOWN_TICK_MS = 1_000

export const APPROVALS_PATH = '/approvals'

/** The header badge's count endpoint (R25.1). */
export const PENDING_COUNT_ENDPOINT = '/api/approvals?status=pending&countOnly=1'

/** The inbox list endpoint: pending requests only (R25.2). */
export const PENDING_LIST_ENDPOINT = '/api/approvals?status=pending'

export function approvalEndpoint(id: string): string {
  return `/api/approvals/${encodeURIComponent(id)}`
}

export const APPROVAL_KIND_LABEL: Record<ApprovalKind, string> = {
  deployment: 'Deployment',
  promotion: 'Promotion',
}

export const APPROVAL_STATUS_LABEL: Record<ApprovalStatus, string> = {
  pending: 'Pending',
  approved: 'Approved',
  consumed: 'Approved',
  rejected: 'Rejected',
  expired: 'Expired',
  invalidated: 'Invalidated',
  canceled: 'Canceled',
  failed_to_start: 'Failed to start',
}

/** The Client_Identity as "name version", or a fallback when the client did not report one. */
export function requestedByText(requestedBy: { name: string; version: string } | null): string {
  const name = requestedBy?.name.trim() ?? ''
  if (name === '') return 'Unknown client'
  const version = requestedBy?.version.trim() ?? ''
  return version === '' ? name : `${name} ${version}`
}

/**
 * The time left before expiry (R25.2): "Expires in 23 h 59 min",
 * "Expires in 4 min 12 s", "Expires in 9 s", or "Expired" once the time has
 * passed. Returns the raw text when `expiresAt` does not parse.
 */
export function countdownText(expiresAt: string, now: number): string {
  const expires = Date.parse(expiresAt)
  if (Number.isNaN(expires)) return `Expires ${expiresAt}`
  const totalSeconds = Math.floor((expires - now) / 1000)
  if (totalSeconds <= 0) return 'Expired'
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  if (hours > 0) return `Expires in ${hours} h ${minutes} min`
  if (minutes > 0) return `Expires in ${minutes} min ${seconds} s`
  return `Expires in ${seconds} s`
}

/** True when the request's expiry time has passed. */
export function isExpired(expiresAt: string, now: number): boolean {
  const expires = Date.parse(expiresAt)
  return !Number.isNaN(expires) && expires <= now
}

/** The header badge text, or null when nothing is pending so no badge is shown (R25.1). */
export function pendingBadgeText(count: number | null | undefined): string | null {
  if (typeof count !== 'number' || !Number.isFinite(count) || count < 1) return null
  return count > 99 ? '99+' : String(Math.floor(count))
}

/** The accessible name of the header link. */
export function approvalsLinkLabel(count: number | null | undefined): string {
  const badge = pendingBadgeText(count)
  if (badge === null) return 'Approvals'
  return count === 1 ? 'Approvals, 1 pending' : `Approvals, ${badge} pending`
}

/** The full inbox list: every status, newest first; the inbox puts pending ones first. */
export const APPROVALS_LIST_ENDPOINT = '/api/approvals'

export function approveEndpoint(id: string): string {
  return `${approvalEndpoint(id)}/approve`
}

export function rejectEndpoint(id: string): string {
  return `${approvalEndpoint(id)}/reject`
}

/**
 * Pending requests first, each group newest first (R25.2). Returns a new
 * array; the input order breaks ties so the sort is stable.
 */
export function sortApprovals<T extends { status: ApprovalStatus; requestedAt: string }>(items: readonly T[]): T[] {
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => {
      const pa = a.item.status === 'pending' ? 0 : 1
      const pb = b.item.status === 'pending' ? 0 : 1
      if (pa !== pb) return pa - pb
      if (a.item.requestedAt !== b.item.requestedAt) return a.item.requestedAt < b.item.requestedAt ? 1 : -1
      return a.index - b.index
    })
    .map(({ item }) => item)
}

/** A refused approve or reject, read from the route's error body (R7.7, R25.4). */
export type ApprovalActionFailure<A> = {
  /** True for 400 `confirmation_mismatch`: the request is still pending. */
  mismatch: boolean
  code: string | null
  message: string
  /** The run gate reasons of a `failed_to_start`, as readable text. */
  reasons: string[]
  /** The current approval view the route returned, if any. */
  approval: A | null
}

export function approvalActionFailure<A = unknown>(
  status: number,
  body: unknown,
  fallback: string,
): ApprovalActionFailure<A> {
  const record = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {}
  const code = typeof record.code === 'string' ? record.code : null
  const message = typeof record.error === 'string' && record.error.trim() !== '' ? record.error : fallback
  const reasons = Array.isArray(record.reasons)
    ? record.reasons.flatMap((reason) => {
        if (typeof reason === 'string') return [reason]
        if (typeof reason === 'object' && reason !== null) {
          const r = reason as Record<string, unknown>
          if (typeof r.message === 'string') return [r.message]
          if (typeof r.code === 'string') return [r.code]
        }
        return []
      })
    : []
  const approval = typeof record.approval === 'object' && record.approval !== null ? (record.approval as A) : null
  return { mismatch: status === 400 && code === 'confirmation_mismatch', code, message, reasons, approval }
}

export const TEST_LEVEL_LABEL: Record<'NoTestRun' | 'RunLocalTests' | 'RunAllTestsInOrg', string> = {
  NoTestRun: 'No tests',
  RunLocalTests: 'Run local tests',
  RunAllTestsInOrg: 'Run all tests in org',
}

/** The dashboard banner text for pending requests. */
export function pendingApprovalsText(count: number): string {
  return count === 1
    ? 'An agent is waiting for your approval of 1 production change.'
    : `An agent is waiting for your approval of ${count} production changes.`
}
