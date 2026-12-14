/**
 * Property 17: Sync planning.
 *
 * **Validates: Requirements 10.4, 10.5, 10.7, 8.6**
 */
import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { compareDates, planSync, type SyncPlanInput } from './plan'
import type { TrackingSelection } from './selection'
import { SUPPORTED_METADATA_TYPES } from '../salesforce/metadata-types'

const RUNS = { numRuns: 200 }

const supported = new Set<string>(SUPPORTED_METADATA_TYPES)
/** A small universe so selections, stored rows, and listings overlap often. */
const TYPES = [...SUPPORTED_METADATA_TYPES.slice(0, 4), 'Layout']
const NAMES = ['Account', 'Foo', 'My_Class', 'Account.Name__c', 'a1']

const typeArb = fc.constantFrom(...TYPES)
const nameArb = fc.constantFrom(...NAMES)
const idArb = fc.tuple(typeArb, nameArb).map(([t, n]) => `${t}:${n}`)

/** Dates in a narrow window, sometimes spelled with an offset instead of `Z`. */
const dateArb = fc
  .tuple(fc.integer({ min: 0, max: 20 }), fc.boolean())
  .map(([minute, offsetSpelling]) => {
    const iso = new Date(Date.UTC(2024, 0, 1, 0, minute)).toISOString()
    return offsetSpelling ? iso.replace('Z', '+00:00') : iso
  })

const selectionArb: fc.Arbitrary<TrackingSelection> = fc.record({
  all: fc.boolean(),
  types: fc.uniqueArray(typeArb, { maxLength: 3 }),
  components: fc.uniqueArray(idArb, { maxLength: 4 }),
})

const storedArb = fc
  .array(fc.tuple(idArb, dateArb), { maxLength: 10 })
  .map((rows) => new Map(rows.map(([id, d]) => [id, { lastModified: d }])))

const listingsArb = fc
  .array(fc.tuple(typeArb, fc.array(fc.tuple(nameArb, dateArb), { maxLength: 5 })), { maxLength: 4 })
  .map((entries) => new Map(entries.map(([t, comps]) => [t, new Map(comps)])))

/** Source_Tracking changes, including ids that are not valid change ids. */
const sourceTrackingArb = fc
  .array(fc.oneof(idArb, fc.constantFrom('ApexClass:', 'bad id', 'ApexClass:-flag')), { maxLength: 5 })
  .map((ids) => new Set(ids))

const inputArb: fc.Arbitrary<SyncPlanInput> = fc.record({
  selection: selectionArb,
  stored: storedArb,
  listings: listingsArb,
  sourceTrackingChanged: sourceTrackingArb,
  full: fc.boolean(),
})

/** Independent model of Req 8.2 for ids from the generators above. */
function tracked(s: TrackingSelection, id: string): boolean {
  const m = /^([A-Za-z][A-Za-z0-9]*):([A-Za-z0-9_][A-Za-z0-9_.\/-]*)$/.exec(id)
  if (!m) return false
  const type = m[1]
  return (s.all && supported.has(type)) || s.types.includes(type) || s.components.includes(id)
}

function splitId(id: string): [string, string] {
  const i = id.indexOf(':')
  return [id.slice(0, i), id.slice(i + 1)]
}

function expectedPlan(input: SyncPlanInput): { retrieve: Set<string>; delete: Set<string> } {
  const { selection, stored, listings, sourceTrackingChanged, full } = input
  const del = new Set<string>()
  for (const id of stored.keys()) {
    if (!tracked(selection, id)) {
      del.add(id)
      continue
    }
    const [type, name] = splitId(id)
    const listing = listings.get(type)
    if (listing !== undefined && !listing.has(name)) del.add(id)
  }

  const retrieve = new Set<string>()
  for (const [type, comps] of listings) {
    for (const [name, date] of comps) {
      const id = `${type}:${name}`
      if (!tracked(selection, id)) continue
      const prev = stored.get(id)
      if (full || prev === undefined || compareDates(date, prev.lastModified) > 0) retrieve.add(id)
    }
  }
  for (const id of sourceTrackingChanged) if (tracked(selection, id)) retrieve.add(id)
  for (const id of del) retrieve.delete(id)
  return { retrieve, delete: del }
}

function isSortedUnique(values: string[]): boolean {
  for (let i = 1; i < values.length; i++) if (!(values[i - 1] < values[i])) return false
  return true
}

describe('Property 17: Sync planning', () => {
  it('retrieves and deletes exactly the modelled components', () => {
    fc.assert(
      fc.property(inputArb, (input) => {
        const plan = planSync(input)
        const expected = expectedPlan(input)
        expect(new Set(plan.retrieve)).toEqual(expected.retrieve)
        expect(new Set(plan.delete)).toEqual(expected.delete)
      }),
      RUNS,
    )
  })

  it('returns sorted, deduplicated, disjoint lists', () => {
    fc.assert(
      fc.property(inputArb, (input) => {
        const plan = planSync(input)
        expect(isSortedUnique(plan.retrieve)).toBe(true)
        expect(isSortedUnique(plan.delete)).toBe(true)
        const del = new Set(plan.delete)
        expect(plan.retrieve.filter((id) => del.has(id))).toEqual([])
      }),
      RUNS,
    )
  })

  it('keeps tracked stored components of unlisted types, and deletes untracked ones of any type', () => {
    fc.assert(
      fc.property(inputArb, (input) => {
        const plan = planSync(input)
        const del = new Set(plan.delete)
        for (const id of input.stored.keys()) {
          const [type] = splitId(id)
          if (!tracked(input.selection, id)) expect(del.has(id)).toBe(true)
          else if (!input.listings.has(type)) expect(del.has(id)).toBe(false)
        }
      }),
      RUNS,
    )
  })

  it('with full, retrieves every tracked listed component', () => {
    fc.assert(
      fc.property(inputArb, (raw) => {
        const input = { ...raw, full: true }
        const retrieve = new Set(planSync(input).retrieve)
        for (const [type, comps] of input.listings) {
          for (const name of comps.keys()) {
            const id = `${type}:${name}`
            if (tracked(input.selection, id)) expect(retrieve.has(id)).toBe(true)
          }
        }
      }),
      RUNS,
    )
  })
})
