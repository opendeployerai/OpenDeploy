/**
 * Property 8: Match-by-field Lookup_Rule.
 *
 * **Validates: Requirements 4.5, 4.6**
 *
 * For all generated source and target record sets with match field values,
 * `buildMatchMap` maps a source id to a target id if and only if exactly one
 * target record has an equal match value. Source ids with zero or several
 * target matches get the rule's fallback, and the counts of affected rows
 * equal the number of such source ids referenced by rows.
 */
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { buildMatchMap, resolveExternal, type MatchRecord, type MatchRule, type UnresolvedReason } from './lookups'

const RUNS = { numRuns: 200 }

/** A small value pool so equal values (and ambiguity) occur often; includes blanks and case/space variants. */
const matchValue = fc.oneof(
  { weight: 6, arbitrary: fc.constantFrom('A', 'a', 'B', 'A ', 'Sales', 'sales', 'Ünïcode') },
  { weight: 2, arbitrary: fc.constantFrom<string | null>(null, '', '  ', '\t') },
)

const scenario = fc
  .record({
    rule: fc.record({
      kind: fc.constant('match' as const),
      matchField: fc.constantFrom('DeveloperName', 'Name', 'External_Id__c'),
      fallback: fc.constantFrom('blank' as const, 'fail' as const),
    }),
    /** Polymorphic runs set `object` on every record; others never set it. */
    polymorphic: fc.boolean(),
    sourceCount: fc.integer({ min: 0, max: 8 }),
    targetCount: fc.integer({ min: 0, max: 8 }),
  })
  .chain(({ rule, polymorphic, sourceCount, targetCount }) => {
    const object = polymorphic ? fc.constantFrom('Account', 'Contact') : fc.constant(undefined)
    const record = (prefix: string, i: number) =>
      fc.record({ value: matchValue, object }).map(
        ({ value, object: o }): MatchRecord => (o === undefined ? { id: `${prefix}${i}`, value } : { id: `${prefix}${i}`, value, object: o }),
      )
    const sources = fc.tuple(...Array.from({ length: sourceCount }, (_, i) => record('s', i)))
    const targetPool = fc.tuple(...Array.from({ length: targetCount }, (_, i) => record('t', i)))
    return fc.record({ rule: fc.constant(rule as MatchRule), sources, targetPool }).chain(({ rule, sources, targetPool }) => {
      // Targets may repeat the same record (same id, value and object).
      const targets =
        targetPool.length === 0
          ? fc.constant<MatchRecord[]>([])
          : fc.array(fc.constantFrom(...targetPool), { maxLength: 12 })
      const refValue = fc.oneof(
        sources.length === 0 ? fc.constant('s-missing') : fc.constantFrom(...sources.map((s) => s.id)),
        fc.constantFrom<string | null>('s-missing', 'x9', null, '', ' '),
      )
      return fc.record({
        rule: fc.constant(rule),
        sources: fc.constant(sources as MatchRecord[]),
        targets,
        referenced: fc.array(refValue, { maxLength: 15 }),
      })
    })
  })

const blank = (v: string | null | undefined) => v === null || v === undefined || v.trim() === ''

/** Independent oracle: the reason a source record does not map, or the single matching target id. */
function expected(source: MatchRecord, targets: MatchRecord[]): { id: string } | { reason: UnresolvedReason } {
  if (blank(source.value)) return { reason: 'blank_value' }
  const ids = new Set(
    targets.filter((t) => !blank(t.value) && t.value === source.value && t.object === source.object).map((t) => t.id),
  )
  if (ids.size === 0) return { reason: 'no_match' }
  if (ids.size > 1) return { reason: 'ambiguous' }
  return { id: [...ids][0] }
}

describe('Property 8: Match-by-field Lookup_Rule', () => {
  it('maps exactly-one matches, applies the fallback otherwise, and counts affected rows', () => {
    fc.assert(
      fc.property(scenario, ({ rule, sources, targets, referenced }) => {
        const result = buildMatchMap(rule, sources, targets, referenced)

        // Map / unresolved agree with the oracle for every source id.
        for (const s of sources) {
          const want = expected(s, targets)
          if ('id' in want) {
            expect(result.map.get(s.id)).toBe(want.id)
            expect(result.unresolved.has(s.id)).toBe(false)
          } else {
            expect(result.map.has(s.id)).toBe(false)
            expect(result.unresolved.get(s.id)).toBe(want.reason)
          }
        }
        expect(result.map.size + result.unresolved.size).toBe(sources.length)

        // Counts equal the referencing rows per outcome; blank references are not counted.
        const want = { mapped: 0, noMatch: 0, ambiguous: 0, notInSource: 0, blankValue: 0, blanked: 0, failed: 0 }
        const byId = new Map(sources.map((s) => [s.id, s]))
        for (const ref of referenced) {
          if (blank(ref)) continue
          const s = byId.get(ref as string)
          const outcome = s ? expected(s, targets) : { reason: 'not_in_source' as const }
          if ('id' in outcome) {
            want.mapped++
            continue
          }
          const key = { no_match: 'noMatch', ambiguous: 'ambiguous', not_in_source: 'notInSource', blank_value: 'blankValue' }[
            outcome.reason
          ] as 'noMatch' | 'ambiguous' | 'notInSource' | 'blankValue'
          want[key]++
          if (rule.fallback === 'blank') want.blanked++
          else want.failed++
        }
        expect(result.counts).toEqual(want)

        // Per-row resolution: mapped ids load the target id, others follow the fallback.
        for (const ref of referenced) {
          const r = resolveExternal('Lookup__c', rule, ref, result)
          if (blank(ref)) {
            expect(r).toEqual({ ok: true, value: '' })
          } else if (result.map.has(ref as string)) {
            expect(r).toEqual({ ok: true, value: result.map.get(ref as string) })
          } else if (rule.fallback === 'blank') {
            expect(r).toEqual({ ok: true, value: '' })
          } else {
            expect(r.ok).toBe(false)
          }
        }
      }),
      RUNS,
    )
  })
})
