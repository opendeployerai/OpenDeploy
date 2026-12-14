import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { filterLocalChanges, type LocalChangesFilter, type LocalChangeRow } from './local-changes-view'
import type { LocalChangeClass } from './snapshot'
// Feature: pipeline-project-ux-and-org-tracking, Property 8
// Local changes filtering keeps exactly the changes that satisfy every non-empty filter, in input order.
// **Validates: Requirements 4.4, 6.6**

const TYPES = ['ApexClass', 'CustomObject', 'Layout', 'LightningComponentBundle', 'unknown']
const KINDS: LocalChangeClass[] = ['added', 'modified', 'deleted']
const NAMESPACES: (string | null)[] = [null, 'acme', 'Pkg', 'ns2']

/** Name parts from a small alphabet with mixed case, so text filters often hit. */
const partArb = fc.stringMatching(/^[A-Za-z_]{1,6}$/)
const nameArb = fc.array(partArb, { minLength: 1, maxLength: 3 }).map((parts) => parts.join('.'))

/** Display_Name either equals the full name or differs from it (e.g. a stripped prefix), to tell the two apart. */
const changeArb = fc
  .record({
    type: fc.constantFrom(...TYPES),
    fullName: nameArb,
    displayChoice: fc.oneof(fc.constant<'same'>('same'), nameArb),
    kind: fc.constantFrom(...KINDS),
    namespace: fc.constantFrom(...NAMESPACES),
  })
  .map(({ type, fullName, displayChoice, kind, namespace }) => ({
    type,
    fullName,
    displayName: displayChoice === 'same' ? fullName : displayChoice,
    class: kind,
    namespace,
  }))

const listArb = fc
  .array(changeArb, { maxLength: 20 })
  .map((changes): LocalChangeRow[] => changes.map((c, i) => ({ ...c, id: `${c.type}:${i}`, files: [] })))

/** Text: absent, blank, random, or a case-changed, padded substring of some name in the list. */
function textArb(changes: LocalChangeRow[]): fc.Arbitrary<string | undefined> {
  const names = changes.flatMap((c) => [c.fullName, c.displayName])
  const options: fc.Arbitrary<string | undefined>[] = [
    fc.constant(undefined),
    fc.constantFrom('', '  ', '\t'),
    fc.stringMatching(/^[A-Za-z_.]{0,4}$/),
  ]
  if (names.length > 0) {
    options.push(
      fc
        .record({
          name: fc.constantFrom(...names),
          a: fc.nat(),
          b: fc.nat(),
          upper: fc.boolean(),
          pad: fc.constantFrom('', ' ', '  '),
        })
        .map(({ name, a, b, upper, pad }) => {
          const start = a % (name.length + 1)
          const end = start + (b % (name.length - start + 1))
          const sub = name.slice(start, end)
          return pad + (upper ? sub.toUpperCase() : sub.toLowerCase()) + pad
        }),
    )
  }
  return fc.oneof(...options)
}

const subsetArb = <T>(values: readonly T[]) =>
  fc.option(fc.subarray([...values]), { nil: undefined })

const caseArb = listArb.chain((changes) =>
  fc
    .record({
      text: textArb(changes),
      types: subsetArb(TYPES),
      kinds: subsetArb(KINDS),
      namespaces: subsetArb(NAMESPACES),
    })
    .map((f) => {
      const filter: LocalChangesFilter = {}
      if (f.text !== undefined) filter.text = f.text
      if (f.types !== undefined) filter.types = f.types
      if (f.kinds !== undefined) filter.kinds = f.kinds
      if (f.namespaces !== undefined) filter.namespaces = f.namespaces
      return { changes, filter }
    }),
)

/** Reference predicate written from the property, independent of the implementation. */
function satisfies(change: LocalChangeRow, filter: LocalChangesFilter): boolean {
  const needle = (filter.text ?? '').trim().toLowerCase()
  const textOk =
    needle === '' ||
    change.fullName.toLowerCase().includes(needle) ||
    change.displayName.toLowerCase().includes(needle)
  const typeOk = !filter.types || filter.types.length === 0 || filter.types.includes(change.type)
  const kindOk = !filter.kinds || filter.kinds.length === 0 || filter.kinds.includes(change.class)
  const nsOk = !filter.namespaces || filter.namespaces.length === 0 || filter.namespaces.includes(change.namespace)
  return textOk && typeOk && kindOk && nsOk
}

describe('Property 8: Local changes filtering', () => {
  it('returns exactly the changes that satisfy every non-empty filter, in input order', () => {
    fc.assert(
      fc.property(caseArb, ({ changes, filter }) => {
        const result = filterLocalChanges(changes, filter)
        const expected = changes.filter((c) => satisfies(c, filter))
        expect(result.map((c) => c.id)).toEqual(expected.map((c) => c.id))
        // Same objects, not copies.
        result.forEach((c, i) => expect(c).toBe(expected[i]))
      }),
      { numRuns: 200 },
    )
  })

  it('an empty filter keeps every change', () => {
    fc.assert(
      fc.property(listArb, fc.constantFrom<LocalChangesFilter>({}, { text: ' ', types: [], kinds: [], namespaces: [] }), (changes, filter) => {
        expect(filterLocalChanges(changes, filter)).toEqual(changes)
      }),
      { numRuns: 100 },
    )
  })
})
