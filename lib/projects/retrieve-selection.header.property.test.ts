import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { clearVisible, type PickerChange, selectVisible, toggleChange } from './retrieve-selection'

// Feature: project-page-ux, Property 3
// Header checkbox selection: select-all adds only non-deleted visible Changes, clear removes
// visible Changes, hidden Changes keep their membership, and no deleted Change is ever selected.
// **Validates: Requirements 2.7, 2.8, 2.9**

const RUNS = { numRuns: 200 }

/** A listing with unique ids, each Change flagged as visible or hidden. */
const listingArb = fc
  .uniqueArray(
    fc.record({
      id: fc.string({ minLength: 1, maxLength: 6 }),
      type: fc.constantFrom('ApexClass', 'Flow', 'CustomObject'),
      name: fc.string({ maxLength: 8 }),
      deleted: fc.boolean(),
      visible: fc.boolean(),
    }),
    { selector: (c) => c.id, maxLength: 20 },
  )
  .map((rows) => {
    const changes: PickerChange[] = rows.map(({ id, type, name, deleted }) => ({
      id,
      type,
      name,
      deleted,
      lastModifiedDate: null,
      lastModifiedByName: null,
    }))
    const visible = changes.filter((_, i) => rows[i].visible)
    return { changes, visible }
  })

/** A starting selection: a subset of listed ids plus some ids not in the listing. */
const scenarioArb = listingArb.chain(({ changes, visible }) =>
  fc
    .record({
      picked: fc.subarray(changes.map((c) => c.id)),
      extra: fc.array(fc.string({ minLength: 7, maxLength: 10 }), { maxLength: 3 }),
    })
    .map(({ picked, extra }) => ({ changes, visible, selected: new Set([...picked, ...extra]) })),
)

describe('Property 3: header checkbox selection', () => {
  it('selectVisible adds every non-deleted visible Change and leaves the rest alone', () => {
    fc.assert(
      fc.property(scenarioArb, ({ changes, visible, selected }) => {
        const before = new Set(selected)
        const next = selectVisible(selected, visible)
        const visibleIds = new Set(visible.map((c) => c.id))
        const expected = new Set(before)
        for (const c of visible) if (!c.deleted) expected.add(c.id)
        expect(next).toEqual(expected)
        for (const c of changes) {
          if (!visibleIds.has(c.id)) expect(next.has(c.id)).toBe(before.has(c.id))
        }
        expect(selected).toEqual(before)
      }),
      RUNS,
    )
  })

  it('clearVisible removes every visible Change and leaves the rest alone', () => {
    fc.assert(
      fc.property(scenarioArb, ({ changes, visible, selected }) => {
        const before = new Set(selected)
        const next = clearVisible(selected, visible)
        const visibleIds = new Set(visible.map((c) => c.id))
        const expected = new Set([...before].filter((id) => !visibleIds.has(id)))
        expect(next).toEqual(expected)
        for (const c of changes) {
          if (!visibleIds.has(c.id)) expect(next.has(c.id)).toBe(before.has(c.id))
        }
        expect(selected).toEqual(before)
      }),
      RUNS,
    )
  })

  it('no sequence of toggle, select-all, and clear selects a deleted Change', () => {
    const scenario = listingArb.chain(({ changes, visible }) =>
      fc
        .array(
          changes.length === 0
            ? fc.constantFrom<'select' | 'clear'>('select', 'clear').map((kind) => ({ kind, index: 0 }))
            : fc.record({
                kind: fc.constantFrom<'toggle' | 'select' | 'clear'>('toggle', 'select', 'clear'),
                index: fc.nat({ max: changes.length - 1 }),
              }),
          { maxLength: 30 },
        )
        .map((ops) => ({ changes, visible, ops })),
    )
    fc.assert(
      fc.property(scenario, ({ changes, visible, ops }) => {
        let selected: Set<string> = new Set()
        for (const op of ops) {
          if (op.kind === 'toggle') selected = toggleChange(selected, changes[op.index])
          else if (op.kind === 'select') selected = selectVisible(selected, visible)
          else selected = clearVisible(selected, visible)
        }
        for (const c of changes) if (c.deleted) expect(selected.has(c.id)).toBe(false)
      }),
      RUNS,
    )
  })
})
