/**
 * Sync planning and Sync_Point bookkeeping for the Org_Tracker (Req 8.6, 10.4,
 * 10.5, 10.7, 10.8, 10.9, 10.11). Pure functions, no I/O.
 */
import type { AuditEntry } from './audit-map'
import { isTracked, type TrackingSelection } from './selection'

/**
 * What a Sync has processed for an Environment (glossary: Sync_Point).
 * `auditAt`/`auditId` mirror `tracking_sync_points.audit_at`/`audit_id`, and
 * `lastModified` mirrors `tracked_components.last_modified` by change id.
 */
export type SyncPoint = {
  /** `CreatedDate` of the newest processed Audit_Entry, or null before the first one. */
  auditAt: string | null
  /** `Id` of that entry, used to order entries that share a `CreatedDate`. */
  auditId: string | null
  /** When the Sync_Point was last advanced. */
  syncedAt: string
  /** `Type:FullName` → last-modified date stored for the component. */
  lastModified: ReadonlyMap<string, string>
}

export type SyncPlanInput = {
  selection: TrackingSelection
  /** `tracked_components` rows by change id. */
  stored: ReadonlyMap<string, { lastModified: string }>
  /** Listed (affected) type → fullName → lastModifiedDate. */
  listings: ReadonlyMap<string, ReadonlyMap<string, string>>
  /** Change ids Source_Tracking reports as changed since the Sync_Point. */
  sourceTrackingChanged: ReadonlySet<string>
  /** "Full resync" or the first Sync: retrieve every tracked listed component. */
  full: boolean
}

export type SyncPlan = { retrieve: string[]; delete: string[] }

/**
 * Compares two date-time strings. Parseable dates compare by instant, so
 * different ISO spellings of the same time are equal; otherwise by string.
 */
export function compareDates(a: string, b: string): number {
  const ta = Date.parse(a)
  const tb = Date.parse(b)
  if (!Number.isNaN(ta) && !Number.isNaN(tb)) return ta < tb ? -1 : ta > tb ? 1 : 0
  return a < b ? -1 : a > b ? 1 : 0
}

function typeOf(changeId: string): string {
  const i = changeId.indexOf(':')
  return i < 0 ? '' : changeId.slice(0, i)
}

function sorted(values: Iterable<string>): string[] {
  return [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

/**
 * Chooses the components a Sync retrieves and the stored components it deletes.
 *
 * - For each listed type, a tracked component is retrieved when it is not
 *   stored or its listing date is later than the stored one (Req 10.4), or
 *   always with `full` (Req 10.11).
 * - Tracked Source_Tracking changes are retrieved (Req 10.5).
 * - Stored components of a listed type that are missing from its listing are
 *   deleted (Req 10.7), and so is every stored component no longer in the
 *   selection (Req 8.6).
 *
 * Deletes win: a component in the delete set is never retrieved. Both lists
 * are deduplicated and sorted.
 */
export function planSync(input: SyncPlanInput): SyncPlan {
  const { selection, stored, listings, sourceTrackingChanged, full } = input
  const retrieve = new Set<string>()
  const remove = new Set<string>()

  for (const [type, components] of listings) {
    for (const [fullName, date] of components) {
      const id = `${type}:${fullName}`
      if (!isTracked(selection, id)) continue
      const prev = stored.get(id)
      if (full || prev === undefined || compareDates(date, prev.lastModified) > 0) retrieve.add(id)
    }
  }

  for (const id of sourceTrackingChanged) {
    if (isTracked(selection, id)) retrieve.add(id)
  }

  for (const id of stored.keys()) {
    if (!isTracked(selection, id)) {
      remove.add(id)
      continue
    }
    const listing = listings.get(typeOf(id))
    if (listing !== undefined && !listing.has(id.slice(typeOf(id).length + 1))) remove.add(id)
  }

  for (const id of remove) retrieve.delete(id)
  return { retrieve: sorted(retrieve), delete: sorted(remove) }
}

/** Orders Audit_Entries by `CreatedDate`, then by `Id` (the audit query's order). */
function compareAudit(aDate: string, aId: string, bDate: string, bId: string): number {
  const byDate = compareDates(aDate, bDate)
  if (byDate !== 0) return byDate
  return aId < bId ? -1 : aId > bId ? 1 : 0
}

export type ProcessedSync = {
  /** The Audit_Entries the Sync processed. */
  entries: readonly AuditEntry[]
  /** Change id → listing date, for components whose retrieve succeeded. */
  succeeded: ReadonlyMap<string, string>
  /** When the Sync finished. Defaults to the previous `syncedAt`. */
  syncedAt?: string
  /** A failed Sync stores nothing new (Req 10.9). */
  failed?: boolean
}

/**
 * Advances the Sync_Point after a Sync (Req 10.8). `auditAt`/`auditId` move to
 * the newest processed entry but never backwards. `lastModified` is updated only
 * for succeeded components, so failed ones keep their old dates and are selected
 * again. A failed Sync returns the previous Sync_Point unchanged (Req 10.9).
 */
export function advanceSyncPoint(prev: SyncPoint, processed: ProcessedSync): SyncPoint {
  if (processed.failed) return prev

  let auditAt = prev.auditAt
  let auditId = prev.auditId
  for (const entry of processed.entries) {
    if (
      auditAt === null ||
      compareAudit(entry.date, entry.id, auditAt, auditId ?? '') > 0
    ) {
      auditAt = entry.date
      auditId = entry.id
    }
  }

  const lastModified = new Map(prev.lastModified)
  for (const [id, date] of processed.succeeded) lastModified.set(id, date)

  return {
    auditAt,
    auditId,
    syncedAt: processed.syncedAt ?? prev.syncedAt,
    lastModified,
  }
}
