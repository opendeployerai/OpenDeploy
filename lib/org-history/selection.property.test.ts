/**
 * Property 15: Tracking selection.
 *
 * **Validates: Requirements 8.2, 8.5, 8.8**
 */
import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { isTracked, trackedTypes, validateSelection, type TrackingSelection } from './selection'
import { SUPPORTED_METADATA_TYPES } from '../salesforce/metadata-types'

const RUNS = { numRuns: 200 }

const supportedType = fc.constantFrom(...SUPPORTED_METADATA_TYPES)
/** Well-formed metadata type names the Change_Finder does not support. */
const unsupportedType = fc.constantFrom('Layout', 'Report', 'Profile', 'StaticResource', 'Dashboard')
const fullName = fc.constantFrom('Account', 'Foo', 'My_Class', 'Account.Name__c', 'force-app/x', 'a1')
/** Strings that are not valid `Type:FullName` ids. */
const malformedId = fc.constantFrom('', 'ApexClass', 'ApexClass:', ':Foo', 'ApexClass:-flag', 'Apex Class:Foo', 'ApexClass:a b', '1Apex:Foo', 'ApexClass:a;rm')

type Piece =
  | { kind: 'ok'; type: string; id: string }
  | { kind: 'unsupported'; type: string; id: string }
  | { kind: 'malformed'; id: string }

type OkPiece = Extract<Piece, { kind: 'ok' }>

const okComponent = fc.tuple(supportedType, fullName).map(([t, n]): OkPiece => ({ kind: 'ok', type: t, id: `${t}:${n}` }))
const unsupportedComponent = fc
  .tuple(unsupportedType, fullName)
  .map(([t, n]): Piece => ({ kind: 'unsupported', type: t, id: `${t}:${n}` }))
const malformedComponent = malformedId.map((id): Piece => ({ kind: 'malformed', id }))

const anyComponent = fc.oneof(okComponent, unsupportedComponent, malformedComponent)
const anyType = fc.oneof(
  supportedType.map((t) => ({ t, ok: true })),
  unsupportedType.map((t) => ({ t, ok: false })),
  fc.constantFrom('', 'apexclass', 'ApexClass:Foo', '-ApexClass', 'Apex Class').map((t) => ({ t, ok: false })),
)

/** A selection that passes validation. */
const validSelection: fc.Arbitrary<TrackingSelection> = fc.record({
  all: fc.boolean(),
  types: fc.array(supportedType, { maxLength: 5 }),
  components: fc.array(okComponent.map((p) => p.id), { maxLength: 5 }),
})

describe('Property 15: Tracking selection', () => {
  it('validateSelection rejects exactly the selections with an invalid id or unsupported type', () => {
    fc.assert(
      fc.property(fc.boolean(), fc.array(anyType, { maxLength: 5 }), fc.array(anyComponent, { maxLength: 5 }), (all, types, comps) => {
        const s: TrackingSelection = { all, types: types.map((x) => x.t), components: comps.map((c) => c.id) }
        const expectedInvalid = [
          ...types.filter((x) => !x.ok).map((x) => x.t),
          ...comps.filter((c) => c.kind !== 'ok').map((c) => c.id),
        ]
        const result = validateSelection(s)
        if (expectedInvalid.length === 0) {
          expect(result.ok).toBe(true)
          if (result.ok) {
            expect(result.value.all).toBe(all)
            expect(new Set(result.value.types)).toEqual(new Set(s.types))
            expect(new Set(result.value.components)).toEqual(new Set(s.components))
          }
        } else {
          expect(result.ok).toBe(false)
          if (!result.ok) {
            expect(result.error.code).toBe('invalid_selection')
            expect(result.error.invalid).toEqual(expectedInvalid)
          }
        }
      }),
      RUNS,
    )
  })

  it('isTracked holds exactly when all+supported, type selected, or component selected', () => {
    fc.assert(
      fc.property(validSelection, anyComponent, (s, c) => {
        const expected =
          c.kind === 'malformed'
            ? false
            : (s.all && c.kind === 'ok') || s.types.includes(c.type) || s.components.includes(c.id)
        expect(isTracked(s, c.id)).toBe(expected)
      }),
      RUNS,
    )
  })

  it('trackedTypes covers every tracked change and includes the types of selected components', () => {
    fc.assert(
      fc.property(validSelection, okComponent, (s, c) => {
        const types = trackedTypes(s)
        if (s.all) expect(types).toEqual(new Set(SUPPORTED_METADATA_TYPES))
        for (const t of s.types) expect(types.has(t)).toBe(true)
        for (const id of s.components) expect(types.has(id.split(':')[0])).toBe(true)
        if (isTracked(s, c.id)) expect(types.has(c.type)).toBe(true)
      }),
      RUNS,
    )
  })

  it('tracking off (empty selection) tracks nothing', () => {
    const off: TrackingSelection = { all: false, types: [], components: [] }
    expect(trackedTypes(off).size).toBe(0)
    fc.assert(
      fc.property(anyComponent, (c) => {
        expect(isTracked(off, c.id)).toBe(false)
      }),
      RUNS,
    )
  })
})
