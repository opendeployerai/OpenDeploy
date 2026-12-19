/**
 * Change_Finder: lists the Changes in a source Environment's org and resolves
 * a requested selection against that listing (Requirement 7).
 *
 * Listings are the `change_listing` Org_Detail, keyed by the org's username
 * and the Recent_Changes_Window in days (org-metadata-cache R1.1, R2.1, R2.2):
 * a fresh Stored_Copy is reused, a stale one is returned while a
 * Background_Refresh runs, and a refresh reads the org (Req 7.9).
 */

import { detailKeys } from '../org-details/kinds'
import { detailMeta, readDetail, type DetailCollector, type DetailMeta } from '../org-details/detail-meta'
import { getOrgDetailService } from '../org-details/service'
import { getOrgGateway, OrgGatewayError, type ChangeListing, type CliError } from '../salesforce'
import { getStorage, type SelectedChange } from '../storage'

export { filterRecent } from './filter'

export const MIN_WINDOW_DAYS = 1
export const MAX_WINDOW_DAYS = 365

/** A Recent_Changes_Window must be a whole number of days in 1..365 (Req 7.6). */
export function validateWindow(days: unknown): { ok: true; days: number } | { ok: false } {
  if (typeof days !== 'number' || !Number.isInteger(days)) return { ok: false }
  if (days < MIN_WINDOW_DAYS || days > MAX_WINDOW_DAYS) return { ok: false }
  return { ok: true, days }
}

export type FinderListing = ChangeListing & {
  /** When the org was queried, as an ISO timestamp. */
  fetchedAt: string
  /** The Recent_Changes_Window the listing was made with. */
  windowDays: number
  /** The Change_Listing's Read_Time and refresh state (org-metadata-cache R2.4). */
  detail?: DetailMeta
}

/** Thrown by `listChanges` when the source Environment cannot be used. */
export class ChangeFinderError extends Error {
  readonly reason: 'environment_not_found' | 'environment_removed'
  readonly envId: string

  constructor(reason: ChangeFinderError['reason'], envId: string) {
    super(
      reason === 'environment_not_found'
        ? 'The source environment does not exist.'
        : 'The source environment has been removed.',
    )
    this.name = 'ChangeFinderError'
    this.reason = reason
    this.envId = envId
  }
}

export type FinderOptions = {
  /** Clock for the listing window. Defaults to the system clock. */
  now?: () => Date
}

/**
 * The Changes in the source Environment's org, read through the
 * `change_listing` Org_Detail for the saved window. `fetchedAt` is the
 * Stored_Copy's Read_Time. Throws `ChangeFinderError` for an unknown or
 * removed Environment and the gateway's error (such as `OrgGatewayError`)
 * when the org cannot be queried. Failures are not stored.
 */
export async function listChanges(
  envId: string,
  options: {
    refresh?: boolean
    /** Records the envelope and returns the Stored_Copy when a read fails (R3.8, R7.1). */
    detail?: DetailCollector
  } & FinderOptions = {},
): Promise<FinderListing> {
  const now = options.now ?? (() => new Date())
  const storage = getStorage()

  const environment = await storage.environments.get(envId)
  if (!environment) throw new ChangeFinderError('environment_not_found', envId)
  if (environment.removedAt) throw new ChangeFinderError('environment_removed', envId)

  const windowDays = await storage.settings.get('recentChangesWindowDays')
  const { kind, scope, key } = detailKeys.changeListing(environment.username, windowDays)
  const load = async (): Promise<ChangeListing> => {
    const gateway = await getOrgGateway()
    return gateway.listChanges(environment.username, { windowDays, now: now() })
  }

  // Without a collector, a failed read rethrows the gateway's own error, not the copy.
  const envelope = await readDetail(
    kind,
    () => getOrgDetailService().get(kind, scope, key, load, { refresh: options.refresh }),
    options.detail,
  )
  return {
    tracking: envelope.value.tracking,
    changes: envelope.value.changes,
    fetchedAt: envelope.readAt,
    windowDays,
    detail: detailMeta(envelope),
  }
}

export type ResolveSelectionResult =
  | { ok: true; changes: SelectedChange[] }
  | { ok: false; reason: ChangeFinderError['reason']; message: string }
  /** The org could not be queried; the caller keeps the saved selection (Req 7.11). */
  | { ok: false; reason: 'listing_failed'; message: string; error: CliError | null }
  | { ok: false; reason: 'unknown_changes'; ids: string[] }
  /** Deleted Changes are shown but cannot be selected (Req 7.8). */
  | { ok: false; reason: 'deleted_changes'; ids: string[] }

/**
 * Resolves the requested `Type:FullName` ids against the current listing, in
 * request order and without duplicates. Never writes to storage: saving the
 * result (and computing its selection hash) is the deployment service's job.
 */
export async function resolveSelection(
  envId: string,
  ids: readonly string[],
  options: FinderOptions = {},
): Promise<ResolveSelectionResult> {
  let listing: FinderListing
  try {
    listing = await listChanges(envId, { now: options.now })
  } catch (error) {
    if (error instanceof ChangeFinderError) {
      return { ok: false, reason: error.reason, message: error.message }
    }
    if (error instanceof OrgGatewayError) {
      return { ok: false, reason: 'listing_failed', message: error.message, error: error.error }
    }
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, reason: 'listing_failed', message, error: null }
  }

  const byId = new Map(listing.changes.map((change) => [change.id, change]))
  const requested = [...new Set(ids)]
  const unknown = requested.filter((id) => !byId.has(id))
  if (unknown.length > 0) return { ok: false, reason: 'unknown_changes', ids: unknown }

  const deleted = requested.filter((id) => byId.get(id)!.kind === 'deleted')
  if (deleted.length > 0) return { ok: false, reason: 'deleted_changes', ids: deleted }

  return { ok: true, changes: requested.map((id) => ({ ...byId.get(id)! })) }
}
