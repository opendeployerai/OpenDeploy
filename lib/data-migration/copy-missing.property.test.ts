/**
 * Property 25: Copy missing selection.
 *
 * **Validates: Requirements 16.2, 16.3**
 *
 * For all finished comparisons, the copy selection's `onlySourceIds` per
 * Plan_Object equals the set of source ids in the only in source category
 * (objects matched to Plan_Objects case-insensitively, keyed by the plan's
 * name, without repeats, objects with none absent). `pairs` holds exactly the
 * identical and different lines of objects compared by a Composite_Key or
 * External_Id_Field, and no line of another category (only in target,
 * duplicate key) is selected.
 */
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { ComparisonResultLine } from './compare'
import { copyMissingLine, selectCopyMissing, type CopyMissingObjectResults } from './copy-missing'
import type { ComparisonCategory, MatchKey, MigrationPlan } from './types'

const RUNS = { numRuns: 200 }

const OBJECT_NAMES = ['Account', 'Contact', 'Opportunity', 'Case'] as const
/** A small id pool so the same source id repeats within and across objects. */
const SOURCE_IDS = ['S1', 'S2', 'S3', 'S4', 'S5'] as const
const TARGET_IDS = ['T1', 'T2', 'T3'] as const
const CATEGORIES: ComparisonCategory[] = ['only_in_source', 'only_in_target', 'identical', 'different', 'duplicate_key']

const caseVariant = (name: string) =>
  fc.constantFrom(name, name.toLowerCase(), name.toUpperCase())

const matchKeyArb: fc.Arbitrary<MatchKey> = fc.oneof(
  fc.constant<MatchKey>({ kind: 'id_map' }),
  fc.constant<MatchKey>({ kind: 'external_id', field: 'Ext__c' }),
  fc.constant<MatchKey>({ kind: 'composite', fields: ['Name', 'Email'] }),
)

const lineArb: fc.Arbitrary<ComparisonResultLine> = fc.record({
  key: fc.constantFrom('', 'k1', 'k2', 'k3'),
  category: fc.constantFrom(...CATEGORIES),
  sourceId: fc.option(fc.constantFrom(...SOURCE_IDS), { nil: null, freq: 5 }),
  targetId: fc.option(fc.constantFrom(...TARGET_IDS), { nil: null, freq: 5 }),
  fields: fc.constant([]),
  notComparable: fc.constant([]),
})

const objectResultsArb: fc.Arbitrary<{ object: string; matchKey: MatchKey; lines: ComparisonResultLine[] }> = fc
  .constantFrom(...OBJECT_NAMES, 'Lead')
  .chain((name) =>
    fc.record({
      object: caseVariant(name),
      matchKey: matchKeyArb,
      lines: fc.array(lineArb, { maxLength: 12 }),
    }),
  )

const scenarioArb = fc.record({
  planNames: fc.subarray([...OBJECT_NAMES], { minLength: 1 }),
  objects: fc.array(objectResultsArb, { maxLength: 5 }),
})

function planOf(names: string[]): Pick<MigrationPlan, 'objects'> {
  return { objects: names.map((object) => ({ object })) } as unknown as Pick<MigrationPlan, 'objects'>
}

/** Reference model written from the property statement. */
function expected(planNames: string[], objects: readonly { object: string; matchKey: MatchKey; lines: ComparisonResultLine[] }[]) {
  const onlySourceIds: Record<string, string[]> = {}
  const pairs: { object: string; sourceId: string; targetId: string }[] = []
  for (const { object, matchKey, lines } of objects) {
    const planName = planNames.find((n) => n.toLowerCase() === object.toLowerCase()) ?? null
    for (const line of lines) {
      if (line.category === 'only_in_source' && line.sourceId && planName !== null) {
        const ids = (onlySourceIds[planName] ??= [])
        if (!ids.includes(line.sourceId)) ids.push(line.sourceId)
      }
      if (
        (line.category === 'identical' || line.category === 'different') &&
        matchKey.kind !== 'id_map' &&
        line.sourceId &&
        line.targetId
      ) {
        pairs.push({ object, sourceId: line.sourceId, targetId: line.targetId })
      }
    }
  }
  return { onlySourceIds, pairs }
}

describe('Property 25: Copy missing selection', () => {
  it('copies exactly the only in source ids of Plan_Objects and pairs exactly the key-matched lines', () => {
    fc.assert(
      fc.property(scenarioArb, ({ planNames, objects }) => {
        const input: CopyMissingObjectResults[] = objects.map((o) => ({ ...o, lines: o.lines }))
        const selection = selectCopyMissing(planOf(planNames), input)
        const want = expected(planNames, objects)

        expect(selection.onlySourceIds).toEqual(want.onlySourceIds)
        expect(selection.pairs).toEqual(want.pairs)

        // Keys are plan names, every copy set is non-empty and has no repeats.
        for (const [name, ids] of Object.entries(selection.onlySourceIds)) {
          expect(planNames).toContain(name)
          expect(ids.length).toBeGreaterThan(0)
          expect(new Set(ids).size).toBe(ids.length)
        }
      }),
      RUNS,
    )
  })

  it('a line of another category never contributes, whatever the Match_Key', () => {
    fc.assert(
      fc.property(lineArb, matchKeyArb, (line, matchKey) => {
        const effect = copyMissingLine(line, matchKey)
        if (line.category === 'only_in_target' || line.category === 'duplicate_key') {
          expect(effect).toBeNull()
        } else if (line.category === 'only_in_source') {
          expect(effect).toEqual(line.sourceId ? { kind: 'copy', sourceId: line.sourceId } : null)
        } else if (matchKey.kind === 'id_map') {
          expect(effect).toBeNull()
        } else {
          expect(effect).toEqual(
            line.sourceId && line.targetId ? { kind: 'pair', sourceId: line.sourceId, targetId: line.targetId } : null,
          )
        }
      }),
      RUNS,
    )
  })
})
