/**
 * Property 7: In_Plan_Lookup rewrite.
 *
 * **Validates: Requirements 3.6, 3.7**
 *
 * For all rows, edge sets, nillable flags, and ID_Maps, `transformRow` sets
 * each non-deferred In_Plan_Lookup to `idMap(value)` when present (for a
 * polymorphic field, the first referenced object in edge order with an entry
 * wins). Otherwise it leaves the field blank when it is nillable, and
 * otherwise marks the row failed with the "not migrated" reason. Each
 * Deferred_Lookup is blank in the output and its source id is kept in
 * `srcLookups`.
 */
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { FieldInfo } from './describe'
import type { Edge } from './graph'
import { buildTransformContext, transformRow, type IdMapLookup } from './transform'

const RUNS = { numRuns: 200 }

const OBJECT = 'Child__c'
const PARENTS = ['Account', 'Contact', 'Parent__c'] as const
/** A small id pool so ID_Map hits, misses, and shared ids across parents all occur. */
const SOURCE_IDS = ['001A', '001B', '003C', '003D', 'a00E'] as const

type LookupSpec = {
  field: string
  /** Referenced Plan_Objects in edge order (polymorphic when more than one). */
  to: string[]
  /** Which of the edges are Deferred_Lookups. */
  deferredEdges: boolean[]
  nillable: boolean
  value: string
}

function fieldInfo(name: string, nillable: boolean): FieldInfo {
  return {
    name,
    type: 'reference',
    length: 18,
    createable: true,
    updateable: true,
    nillable,
    externalId: false,
    referenceTo: [],
    relationshipOrder: null,
  }
}

const lookupSpec = (index: number): fc.Arbitrary<LookupSpec> =>
  fc
    .uniqueArray(fc.constantFrom(...PARENTS), { minLength: 1, maxLength: PARENTS.length })
    .chain((to) =>
      fc.record({
        field: fc.constant(`Ref${index}__c`),
        to: fc.constant(to),
        deferredEdges: fc.array(fc.boolean(), {
          minLength: to.length,
          maxLength: to.length,
        }),
        nillable: fc.boolean(),
        value: fc.oneof(
          { weight: 5, arbitrary: fc.constantFrom(...SOURCE_IDS) },
          { weight: 1, arbitrary: fc.constantFrom('', '  ') },
        ),
      }),
    )

/** ID_Map entries keyed by `object\0sourceId`. */
const idMapEntries = fc.dictionary(
  fc.tuple(fc.constantFrom(...PARENTS), fc.constantFrom(...SOURCE_IDS)).map(([o, id]) => `${o}\u0000${id}`),
  fc.stringMatching(/^[a-zA-Z0-9]{15}$/),
)

const scenario = fc.record({
  lookups: fc.integer({ min: 1, max: 5 }).chain((n) => fc.tuple(...Array.from({ length: n }, (_, i) => lookupSpec(i)))),
  plainValue: fc.string({ maxLength: 10 }),
  idMap: idMapEntries,
  sourceId: fc.constantFrom('a01X', 'a01Y'),
})

describe('Property 7: In_Plan_Lookup rewrite', () => {
  it('rewrites, blanks, fails, or defers each In_Plan_Lookup as the ID_Map dictates', () => {
    fc.assert(
      fc.property(scenario, ({ lookups, plainValue, idMap, sourceId }) => {
        const map = new Map(Object.entries(idMap))
        const calls: Array<[string, string]> = []
        const lookup: IdMapLookup = (object, id) => {
          calls.push([object, id])
          return map.get(`${object}\u0000${id}`)
        }

        const edges: Edge[] = []
        const deferred: Edge[] = []
        for (const spec of lookups) {
          spec.to.forEach((to, i) => {
            const edge: Edge = { from: OBJECT, field: spec.field, to, deferrable: spec.nillable }
            edges.push(edge)
            if (spec.deferredEdges[i]) deferred.push(edge)
          })
        }
        // An edge of another object never affects this object's rows.
        edges.push({ from: 'Other__c', field: 'Name', to: 'Account', deferrable: false })

        const fields = ['Id', 'Name', ...lookups.map((l) => l.field)]
        const ctx = buildTransformContext({
          object: OBJECT,
          fields,
          targetFields: [fieldInfo('Name', true), ...lookups.map((l) => fieldInfo(l.field, l.nillable))],
          maskingRules: {},
          lookupRules: {},
          edges,
          deferred,
          skipMigrated: false,
          idMap: lookup,
          random: () => 0.5,
        })

        const row: Record<string, string> = { Id: sourceId, Name: plainValue }
        for (const spec of lookups) row[spec.field] = spec.value

        const result = transformRow(ctx, row)

        // Oracle.
        const expectedValues: string[] = [plainValue]
        const expectedReasons: string[] = []
        const expectedBlanked: string[] = []
        const expectedSrc: Record<string, string> = {}
        for (const spec of lookups) {
          expectedSrc[spec.field] = spec.value
          const isDeferred = spec.deferredEdges.some(Boolean)
          if (spec.value.trim() === '' || isDeferred) {
            expectedValues.push('')
            continue
          }
          const hit = spec.to.map((to) => map.get(`${to}\u0000${spec.value}`)).find((v) => v)
          if (hit) expectedValues.push(hit)
          else {
            expectedValues.push('')
            if (spec.nillable) expectedBlanked.push(spec.field)
            else expectedReasons.push(`${spec.field}: the referenced record ${spec.value} was not migrated.`)
          }
        }

        expect(ctx.header).toEqual(fields.slice(1))
        expect(ctx.deferredFields).toEqual(lookups.filter((l) => l.deferredEdges.some(Boolean)).map((l) => l.field))
        expect(result.status).toBe(expectedReasons.length > 0 ? 'failed' : 'ok')
        if (result.status === 'skipped') return
        expect(result.sourceId).toBe(sourceId)
        expect(result.values).toEqual(expectedValues)
        expect(result.blanked).toEqual(expectedBlanked)
        if (result.status === 'failed') {
          expect(result.reasons).toEqual(expectedReasons)
          expect(result.srcLookups).toEqual(expectedSrc)
        } else {
          expect(result.pending.sourceId).toBe(sourceId)
          expect(result.pending.srcLookups).toEqual(expectedSrc)
        }

        // Deferred and blank lookups never consult the ID_Map; others only ask their own referenced objects.
        for (const [object, id] of calls) {
          const spec = lookups.find((l) => l.value === id && (l.to as readonly string[]).includes(object) && !l.deferredEdges.some(Boolean))
          expect(spec).toBeDefined()
        }
      }),
      RUNS,
    )
  })
})
