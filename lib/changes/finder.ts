/**
 * Change_Finder: lists the Changes in a source Environment's org and resolves
 * a requested selection against that listing (Requirement 7).
 *
 * Listings are cached per Environment id for 60 seconds (Req 7.10); a refresh
 * bypasses and replaces the entry (Req 7.9). The cache lives on globalThis so
 * Next.js dev hot reloads and separate route bundles share it.
 */

import { getOrgGateway, OrgGatewayError, type ChangeListing, type CliError } from '../salesforce'
import { getStorage, type SelectedChange } from '../storage'

export { filterRecent } from './filter'

/** How long a listing is reused without a refresh (Req 7.10). */
export const CHANGE_CACHE_TTL_MS = 60_000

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
  /** Clock for the cache and the listing window. Defaults to the system clock. */
  now?: () => Date
}

type CacheEntry = { listing: FinderListing; fetchedAtMs: number }

const CACHE_KEY = Symbol.for('opendeploy.changeFinderCache')
type CacheHolder = { [CACHE_KEY]?: Map<string, CacheEntry> }

function cache(): Map<string, CacheEntry> {
  const holder = globalThis as CacheHolder
  holder[CACHE_KEY] ??= new Map()
  return holder[CACHE_KEY]
}

/** Test hook: forget every cached listing. */
export function clearChangeCacheForTests(): void {
  cache().clear()
}

/**
 * The Changes in the source Environment's org. Reuses a listing made less than
 * 60 seconds ago with the same window unless `refresh` is set. Throws
 * `ChangeFinderError` for an unknown or removed Environment and
 * `OrgGatewayError` when the org cannot be queried. Failures are not cached.
 */
export async function listChanges(
  envId: string,
  options: { refresh?: boolean } & FinderOptions = {},
): Promise<FinderListing> {
  const now = options.now ?? (() => new Date())
  const storage = getStorage()

  const environment = await storage.environments.get(envId)
  if (!environment) throw new ChangeFinderError('environment_not_found', envId)
  if (environment.removedAt) throw new ChangeFinderError('environment_removed', envId)

  const windowDays = await storage.settings.get('recentChangesWindowDays')
  const entries = cache()
  const cached = entries.get(envId)
  const nowMs = now().getTime()
  if (
    !options.refresh &&
    cached &&
    cached.listing.windowDays === windowDays &&
    nowMs - cached.fetchedAtMs < CHANGE_CACHE_TTL_MS
  ) {
    return cached.listing
  }

  const gateway = await getOrgGateway()
  const fetchedAt = now()
  const result = await gateway.listChanges(environment.username, { windowDays, now: fetchedAt })
  const listing: FinderListing = {
    tracking: result.tracking,
    changes: result.changes,
    fetchedAt: fetchedAt.toISOString(),
    windowDays,
  }
  entries.set(envId, { listing, fetchedAtMs: fetchedAt.getTime() })
  return listing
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
