/**
 * Property 18: Sync_Point advances only on success.
 *
 * **Validates: Requirements 10.8, 10.9**
 */
import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { advanceSyncPoint, type ProcessedSync, type SyncPoint } from './plan'
import type { AuditEntry } from './audit-map'

const RUNS = { numRuns: 200 }

/** A narrow date range so entries often share a `CreatedDate` and tie-break on `Id`. */
const isoDate = fc
  .integer({ min: 0, max: 20 })
  .map((n) => new Date(Date.UTC(2024, 0, 1, 0, 0, n)).toISOString())
const auditId = fc.constantFrom('0Ym01', '0Ym02', '0Ym03', '0Ym0A', '0Ym0b')
const changeId = fc.constantFrom(
  'ApexClass:Foo',
  'ApexClass:Bar',
  'ApexTrigger:T1',
  'CustomObject:Account',
  'CustomField:Account.Name__c',
  'Flow:My_Flow',
)

const entry: fc.Arbitrary<AuditEntry> = fc.record({
  id: auditId,
  date: isoDate,
  user: fc.constant('Admin'),
  action: fc.constant('changedApexClass'),
  section: fc.constant('Apex Class'),
  display: fc.constant('Changed class'),
})

const syncPoint: fc.Arbitrary<SyncPoint> = fc.record({
  audit: fc.option(fc.tuple(isoDate, auditId), { nil: null }),
  syncedAt: isoDate,
  lastModified: fc.array(fc.tuple(changeId, isoDate), { maxLength: 6 }),
}).map(({ audit, syncedAt, lastModified }) => ({
  auditAt: audit?.[0] ?? null,
  auditId: audit?.[1] ?? null,
  syncedAt,
  lastModified: new Map(lastModified),
}))

/** Components the Sync tried to retrieve, each marked succeeded or failed. */
const outcomes = fc.array(fc.tuple(changeId, isoDate, fc.boolean()), { maxLength: 8 }).map((rows) => {
  const byId = new Map<string, { date: string; ok: boolean }>()
  for (const [id, date, ok] of rows) byId.set(id, { date, ok })
  const succeeded = new Map<string, string>()
  const failed = new Set<string>()
  for (const [id, { date, ok }] of byId) {
    if (ok) succeeded.set(id, date)
    else failed.add(id)
  }
  return { succeeded, failed }
})

/** Reference order of the audit query: `CreatedDate` instant, then `Id`. */
function cmp(aDate: string, aId: string, bDate: string, bId: string): number {
  const d = Date.parse(aDate) - Date.parse(bDate)
  if (d !== 0) return d < 0 ? -1 : 1
  return aId < bId ? -1 : aId > bId ? 1 : 0
}

function newest(prev: SyncPoint, entries: readonly AuditEntry[]): { date: string; id: string } | null {
  let best = prev.auditAt === null ? null : { date: prev.auditAt, id: prev.auditId ?? '' }
  for (const e of entries) {
    if (best === null || cmp(e.date, e.id, best.date, best.id) > 0) best = { date: e.date, id: e.id }
  }
  return best
}

describe('Property 18: Sync_Point advances only on success', () => {
  it('a successful Sync moves auditAt to the newest entry, never backwards, and updates only succeeded components', () => {
    fc.assert(
      fc.property(
        syncPoint,
        fc.array(entry, { maxLength: 8 }),
        outcomes,
        fc.option(isoDate, { nil: undefined }),
        (prev, entries, { succeeded, failed }, syncedAt) => {
          const prevSnapshot = new Map(prev.lastModified)
          const processed: ProcessedSync = { entries, succeeded, syncedAt }
          const next = advanceSyncPoint(prev, processed)

          // auditAt/auditId: newest of previous and processed entries.
          const expected = newest(prev, entries)
          if (expected === null) {
            expect(next.auditAt).toBeNull()
            expect(next.auditId).toBeNull()
          } else {
            expect(next.auditAt).toBe(expected.date)
            expect(next.auditId).toBe(expected.id)
          }

          // Never backwards.
          if (prev.auditAt !== null) {
            expect(next.auditAt).not.toBeNull()
            expect(cmp(next.auditAt!, next.auditId ?? '', prev.auditAt, prev.auditId ?? '')).toBeGreaterThanOrEqual(0)
          }

          // lastModified: succeeded components take their listing date.
          for (const [id, date] of succeeded) expect(next.lastModified.get(id)).toBe(date)
          // Failed components keep their old date (or stay absent).
          for (const id of failed) expect(next.lastModified.get(id)).toBe(prevSnapshot.get(id))
          // Nothing else changes, and no other keys appear.
          const keys = new Set([...prevSnapshot.keys(), ...succeeded.keys()])
          expect(new Set(next.lastModified.keys())).toEqual(keys)
          for (const [id, date] of prevSnapshot) {
            if (!succeeded.has(id)) expect(next.lastModified.get(id)).toBe(date)
          }

          expect(next.syncedAt).toBe(syncedAt ?? prev.syncedAt)

          // The previous Sync_Point is not mutated.
          expect(new Map(prev.lastModified)).toEqual(prevSnapshot)
        },
      ),
      RUNS,
    )
  })

  it('a failed Sync leaves the Sync_Point equal to the previous one', () => {
    fc.assert(
      fc.property(
        syncPoint,
        fc.array(entry, { maxLength: 8 }),
        outcomes,
        fc.option(isoDate, { nil: undefined }),
        (prev, entries, { succeeded }, syncedAt) => {
          const before = {
            auditAt: prev.auditAt,
            auditId: prev.auditId,
            syncedAt: prev.syncedAt,
            lastModified: new Map(prev.lastModified),
          }
          const next = advanceSyncPoint(prev, { entries, succeeded, syncedAt, failed: true })
          expect(next.auditAt).toBe(before.auditAt)
          expect(next.auditId).toBe(before.auditId)
          expect(next.syncedAt).toBe(before.syncedAt)
          expect(new Map(next.lastModified)).toEqual(before.lastModified)
        },
      ),
      RUNS,
    )
  })
})
