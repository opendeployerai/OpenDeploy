/**
 * Pure helpers for the change selection screen (Requirement 7). Client
 * components import this module, so it holds only types and pure functions.
 */

import type { SourceChange } from '../deployment-types'
import type { DetailMeta } from '../org-details/detail-meta'
import type { NamespaceFields } from './namespace-view'

/** The listing `/api/environments/[id]/changes` returns. */
export type ChangeListingResponse = {
  tracking: boolean
  /** `OrgChange`s; the namespace fields are optional for older responses (pipeline-project-ux-and-org-tracking R6, R7). */
  changes: (SourceChange & NamespaceFields)[]
  fetchedAt: string
  windowDays: number
  /** The Change_Listing's Read_Time and refresh state (org-metadata-cache R2.4). */
  detail?: DetailMeta
}

/** Deleted Changes are shown but cannot be selected (Req 7.8). */
export function isSelectable(change: Pick<SourceChange, 'kind'>): boolean {
  return change.kind !== 'deleted'
}

/** The ids of the Changes that can be selected, in list order. */
export function selectableIds(changes: readonly SourceChange[]): string[] {
  return changes.filter(isSelectable).map((change) => change.id)
}

/** Where the list came from: Source_Tracking, or the Recent_Changes_Window (Req 7.1, 7.2). */
export function describeListingSource(listing: Pick<ChangeListingResponse, 'tracking' | 'windowDays'>): string {
  if (listing.tracking) return 'Source tracking'
  return `Recently modified in the last ${listing.windowDays} ${listing.windowDays === 1 ? 'day' : 'days'}`
}

/** A failed listing as shown on screen: the CLI message and, when the CLI is missing, its install link (Req 7.11). */
export type ListingErrorView = { message: string; installUrl: string | null }

export const LISTING_ERROR_FALLBACK = 'Could not list the changes in the source environment.'

/** Reads an API error body (`{ error, code, installUrl? }`) into a `ListingErrorView`. */
export function toListingError(body: unknown, fallback: string = LISTING_ERROR_FALLBACK): ListingErrorView {
  if (typeof body !== 'object' || body === null) return { message: fallback, installUrl: null }
  const record = body as Record<string, unknown>
  const message = typeof record.error === 'string' && record.error.trim() !== '' ? record.error : fallback
  const installUrl =
    record.code === 'cli_not_installed' && typeof record.installUrl === 'string' ? record.installUrl : null
  return { message, installUrl }
}

/**
 * The URL path segment for a change id. `Type:FullName` ids may contain `/`
 * (LightningComponentBundle folders, Flow versions) and always contain `:`.
 */
export function changeIdSegment(id: string): string {
  return encodeURIComponent(id)
}
