// Feature: bulk-data-migration, Property 3: Offered objects
//
// **Validates: Requirements 2.1, 2.2**
//
// For all pairs of generated object lists, `offeredObjects(src, tgt)` contains
// a name if and only if it is in both lists, queryable in the source,
// createable in the target, not in the fixed exclusion list, and not ending
// in an excluded suffix.
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { EXCLUDED_OBJECTS, EXCLUDED_SUFFIXES, offeredObjects, type SObjectSummary } from './describe'

// Plain names, excluded names, and suffixed names, drawn from a small pool so
// the two lists overlap often.
const baseArb = fc.constantFrom('Account', 'Contact', 'Opportunity', 'Lead', 'Case', 'Invoice', 'Widget', 'Order')
const plainArb = fc.oneof(baseArb, fc.tuple(baseArb).map(([b]) => `${b}__c`))
const excludedArb = fc.constantFrom(...EXCLUDED_OBJECTS)
const suffixedArb = fc.tuple(baseArb, fc.constantFrom(...EXCLUDED_SUFFIXES)).map(([b, s]) => `${b}${s}`)
const nameArb = fc.oneof({ weight: 4, arbitrary: plainArb }, excludedArb, suffixedArb)

const listArb = fc
  .uniqueArray(nameArb, { maxLength: 20 })
  .chain((names) =>
    fc.tuple(...names.map((name) => fc.record({ name: fc.constant(name), createable: fc.boolean(), queryable: fc.boolean() }))),
  )
  .map((items): SObjectSummary[] => items.map((i) => ({ ...i, label: `${i.name} label` })))

function expectedOffered(name: string, src: SObjectSummary[], tgt: SObjectSummary[]): boolean {
  const s = src.find((o) => o.name === name)
  const t = tgt.find((o) => o.name === name)
  return (
    s !== undefined &&
    t !== undefined &&
    s.queryable &&
    t.createable &&
    !EXCLUDED_OBJECTS.has(name) &&
    !EXCLUDED_SUFFIXES.some((suffix) => name.endsWith(suffix))
  )
}

describe('Property 3: Offered objects', () => {
  it('offers a name exactly when it is in both lists, queryable, createable, and not excluded', () => {
    fc.assert(
      fc.property(listArb, listArb, (src, tgt) => {
        const offered = offeredObjects(src, tgt).map((o) => o.name)
        const offeredSet = new Set(offered)
        expect(offered.length).toBe(offeredSet.size)
        const allNames = new Set([...src, ...tgt].map((o) => o.name))
        for (const name of allNames) {
          expect(offeredSet.has(name)).toBe(expectedOffered(name, src, tgt))
        }
        for (const name of offeredSet) expect(allNames.has(name)).toBe(true)
      }),
      { numRuns: 200 },
    )
  })
})
