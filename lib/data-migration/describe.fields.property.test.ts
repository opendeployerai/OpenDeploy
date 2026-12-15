import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import {
  COMPATIBLE,
  comparedFields,
  fieldSelection,
  type FieldInfo,
  isCompatible,
  preselectedFields,
} from './describe'

/*
 * Property 4: Field selection.
 * **Validates: Requirements 2.4, 2.5, 2.6, 15.6**
 */

const NAMES = ['Id', 'Name', 'Email__c', 'Phone', 'Amount__c', 'AccountId', 'Owner__c', 'Notes__c', 'Flag__c', 'Day__c']
const TYPES = [...Object.keys(COMPATIBLE), 'textarea', 'boolean', 'date', 'datetime', 'id']
const OBJECTS = ['Account', 'Contact', 'User']

const fieldFor = (name: string): fc.Arbitrary<FieldInfo> =>
  fc.record({
    name: fc.constant(name),
    type: fc.constantFrom(...TYPES),
    length: fc.option(fc.integer({ min: 1, max: 255 }), { nil: null }),
    createable: fc.boolean(),
    updateable: fc.boolean(),
    nillable: fc.boolean(),
    externalId: fc.boolean(),
    referenceTo: fc.uniqueArray(fc.constantFrom(...OBJECTS), { maxLength: 2 }),
    relationshipOrder: fc.constantFrom(null, 0, 1),
  })

const describeArb: fc.Arbitrary<FieldInfo[]> = fc
  .uniqueArray(fc.constantFrom(...NAMES), { maxLength: NAMES.length })
  .chain((names) => fc.tuple(...names.map(fieldFor)))

/** Independent statement of type compatibility from the design's COMPATIBLE table. */
function expectedCompatible(src: FieldInfo, tgt: FieldInfo): boolean {
  if (src.type === 'reference' || tgt.type === 'reference') {
    // Reference fields also need at least one shared referenced object.
    return src.type === tgt.type && src.referenceTo.some((r) => tgt.referenceTo.includes(r))
  }
  return src.type === tgt.type || (COMPATIBLE[src.type] ?? []).includes(tgt.type)
}

describe('Property 4: field selection', () => {
  it('gives each field one status, preselects selectable non-Id fields, and compares compatible fields', () => {
    fc.assert(
      fc.property(describeArb, describeArb, (src, tgt) => {
        const selection = fieldSelection(src, tgt)
        const srcBy = new Map(src.map((f) => [f.name, f]))
        const tgtBy = new Map(tgt.map((f) => [f.name, f]))
        const allNames = new Set([...srcBy.keys(), ...tgtBy.keys()])

        // Exactly one entry per field name in either describe.
        expect(selection.map((e) => e.name).sort()).toEqual([...allNames].sort())
        expect(new Set(selection.map((e) => e.name)).size).toBe(selection.length)

        const expectedSelectable: string[] = []
        const expectedCompared: string[] = []
        for (const e of selection) {
          const s = srcBy.get(e.name)
          const t = tgtBy.get(e.name)
          const inBoth = s !== undefined && t !== undefined
          const compatible = inBoth && expectedCompatible(s, t)
          if (inBoth) expect(isCompatible(s, t)).toBe(compatible)

          const selectable = compatible && t!.createable
          expect(e.status === 'selectable').toBe(selectable)
          // A field that cannot be selected always says why (R2.5).
          expect(e.reason === null).toBe(selectable)
          if (!inBoth) expect(e.status).toBe(s ? 'source_only' : 'target_only')
          else if (!compatible) expect(e.status).toBe('incompatible')
          else if (!t.createable) expect(e.status).toBe('not_createable')

          if (selectable && e.name !== 'Id') expectedSelectable.push(e.name)
          if (compatible) expectedCompared.push(e.name)
        }

        expect([...preselectedFields(selection)].sort()).toEqual(expectedSelectable.sort())
        expect([...comparedFields(selection)].sort()).toEqual(expectedCompared.sort())
      }),
      { numRuns: 200 },
    )
  })
})
