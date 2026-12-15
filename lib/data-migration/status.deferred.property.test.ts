/**
 * Property 14: Deferred update set.
 *
 * **Validates: Requirements 9.2**
 *
 * For all loaded rows with deferred source ids and ID_Maps, `deferredUpdateSet`
 * contains a row if and only if the row has a target id and at least one of its
 * deferred source ids has a target id. Each included row's update sets exactly
 * the deferred fields whose source ids map.
 */
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { deferredUpdateSet, type DeferredRow } from './status'

const RUNS = { numRuns: 200 }

/** A small pool of source ids so rows, lookups, and the ID_Map overlap often. */
const SOURCE_IDS = Array.from({ length: 12 }, (_, i) => `001S${String(i).padStart(11, '0')}`)
const FIELDS = ['ParentId', 'ManagerId__c', 'Primary__c', 'Backup__c'] as const

const sourceId = fc.constantFrom(...SOURCE_IDS)

/** Deferred lookup value: a source id, or one of the "no value" forms. */
const deferredValue = fc.oneof(
  { weight: 4, arbitrary: sourceId },
  { weight: 1, arbitrary: fc.constantFrom<null | undefined | ''>(null, undefined, '') },
)

const row: fc.Arbitrary<DeferredRow> = fc.record({
  sourceId,
  deferred: fc
    .subarray([...FIELDS])
    .chain((fields) => fc.tuple(...fields.map((f) => deferredValue.map((v) => [f, v] as const))))
    .map((entries) => Object.fromEntries(entries)),
})

/** ID_Map entries; `''` values stand for an entry without a target id. */
const idMapEntries = fc
  .subarray(SOURCE_IDS)
  .chain((ids) =>
    fc.tuple(
      ...ids.map((id, i) =>
        fc.oneof(
          { weight: 5, arbitrary: fc.constant(`001T${String(i).padStart(11, '0')}`) },
          { weight: 1, arbitrary: fc.constant('') },
        ).map((t) => [id, t] as const),
      ),
    ),
  )
  .map((entries) => new Map<string, string>(entries))

/** Independent oracle for the property. */
function expected(rows: DeferredRow[], idMap: Map<string, string>) {
  const mapped = (id: string | null | undefined) => (id ? idMap.get(id) || undefined : undefined)
  const out: { sourceId: string; targetId: string; fields: Record<string, string> }[] = []
  for (const r of rows) {
    const targetId = mapped(r.sourceId)
    if (!targetId) continue
    const fields: Record<string, string> = {}
    for (const f of FIELDS) {
      const t = mapped(r.deferred[f])
      if (t) fields[f] = t
    }
    if (Object.keys(fields).length > 0) out.push({ sourceId: r.sourceId, targetId, fields })
  }
  return out
}

describe('Property 14: deferred update set', () => {
  it('includes a row iff it has a target id and a mapped deferred id, setting only mapped fields', () => {
    fc.assert(
      fc.property(fc.array(row, { maxLength: 20 }), idMapEntries, (rows, idMap) => {
        const updates = deferredUpdateSet(rows, idMap)
        expect(updates).toEqual(expected(rows, idMap))

        for (const u of updates) {
          expect(u.targetId).toBe(idMap.get(u.sourceId))
          expect(Object.keys(u.fields).length).toBeGreaterThan(0)
          for (const [field, target] of Object.entries(u.fields)) {
            const src = rows.find((r) => r.sourceId === u.sourceId && r.deferred[field] !== undefined)
            expect(src).toBeDefined()
            expect(target).not.toBe('')
          }
        }
      }),
      RUNS,
    )
  })

  it('gives the same result for a Map and an equivalent lookup function', () => {
    fc.assert(
      fc.property(fc.array(row, { maxLength: 20 }), idMapEntries, (rows, idMap) => {
        const fromMap = deferredUpdateSet(rows, idMap)
        const fromFn = deferredUpdateSet(rows, (id) => idMap.get(id))
        expect(fromFn).toEqual(fromMap)
      }),
      RUNS,
    )
  })
})
