import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { type PickerChange, visibleChanges } from './retrieve-selection'

// Feature: project-page-ux, Property 2
// visibleChanges returns exactly the Changes whose type or name contains the trimmed
// query ignoring case and, when a type is set, whose type equals it, in original order.
// **Validates: Requirements 2.5, 2.6**

/** A small mixed-case alphabet so generated queries often hit names and types. */
const text = fc.string({ unit: fc.constantFrom('a', 'B', 'c', 'D', '_', ' '), maxLength: 8 })
const types = fc.constantFrom('ApexClass', 'apexclass', 'CustomObject', 'Flow', 'LightningComponentBundle')

const change: fc.Arbitrary<PickerChange> = fc.record({
  id: fc.uuid(),
  type: types,
  name: text,
  deleted: fc.boolean(),
  lastModifiedDate: fc.option(fc.constant('2026-01-01T00:00:00.000Z')),
  lastModifiedByName: fc.option(fc.constant('Ada')),
})

/** Queries with optional surrounding whitespace, sometimes cut from a type or name. */
function queryFor(changes: readonly PickerChange[]): fc.Arbitrary<string> {
  const pool = changes.flatMap((c) => [c.type, c.name])
  const substring =
    pool.length === 0
      ? text
      : fc
          .tuple(fc.constantFrom(...pool), fc.nat(), fc.nat())
          .map(([s, a, b]) => s.slice(Math.min(a, b) % (s.length + 1), Math.max(a, b) % (s.length + 1) + 1))
  const core = fc.oneof(text, substring, substring.map((s) => s.toUpperCase()))
  return fc
    .tuple(fc.constantFrom('', ' ', '\t'), core, fc.constantFrom('', ' ', '\n'))
    .map(([pre, q, post]) => pre + q + post)
}

const scenario = fc.array(change, { maxLength: 12 }).chain((changes) =>
  fc.record({
    changes: fc.constant(changes),
    query: queryFor(changes),
    type: fc.option(fc.oneof(types, ...(changes.length ? [fc.constantFrom(...changes.map((c) => c.type))] : []))),
  }),
)

function matches(c: PickerChange, query: string, type: string | null): boolean {
  const q = query.trim().toLowerCase()
  const textOk = c.type.toLowerCase().includes(q) || c.name.toLowerCase().includes(q)
  return textOk && (type === null || c.type === type)
}

describe('Feature: project-page-ux, Property 2: Change filter', () => {
  it('returns exactly the matching Changes in their original order', () => {
    fc.assert(
      fc.property(scenario, ({ changes, query, type }) => {
        const result = visibleChanges(changes, { query, type })
        const expected = changes.filter((c) => matches(c, query, type))
        // Same objects, same order: membership and ordering both hold.
        expect(result).toEqual(expected)
        result.forEach((c, i) => expect(c).toBe(expected[i]))
      }),
      { numRuns: 200 },
    )
  })
})
