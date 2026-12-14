import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { OrgChange } from '../salesforce/gateway'
import { SUPPORTED_METADATA_TYPES } from '../salesforce/metadata-types'
import { filterRecent } from './filter'
// Feature: salesforce-cli-integration, Property 12
// Recent-change filtering selects exactly the window.
// **Validates: Requirements 7.2, 7.4**

const DAY = 24 * 60 * 60 * 1000

const UNSUPPORTED_TYPES = ['Layout', 'Profile', 'CustomLabel', 'apexclass', 'Flows', '']
const INVALID_DATES = ['', 'not a date', 'yesterday', '2026-13-45T00:00:00.000Z', 'NaN']

/** Times are offsets from `now` or from the window start, clustered tightly around both. */
const anchorArb = fc.constantFrom('now', 'start' as const)
const deltaArb = fc.oneof(
  fc.constantFrom(-1, 0, 1),
  fc.integer({ min: -1000, max: 1000 }),
  fc.integer({ min: -2 * DAY, max: 2 * DAY }),
  fc.integer({ min: -400 * DAY, max: 400 * DAY }),
)

const dateArb = fc.oneof(
  { weight: 5, arbitrary: fc.record({ valid: fc.constant(true as const), anchor: anchorArb, delta: deltaArb }) },
  { weight: 1, arbitrary: fc.record({ valid: fc.constant(false as const), text: fc.constantFrom(...INVALID_DATES) }) },
)

const typeArb = fc.oneof(
  { weight: 3, arbitrary: fc.constantFrom<string>(...SUPPORTED_METADATA_TYPES) },
  { weight: 1, arbitrary: fc.constantFrom(...UNSUPPORTED_TYPES) },
)

const recordArb = fc.record({
  type: typeArb,
  date: dateArb,
  kind: fc.constantFrom('changed' as const, 'deleted' as const),
})

// Reference times between 2001 and 2099 so every generated ISO date is valid.
const nowArb = fc.integer({ min: Date.UTC(2001, 0, 1), max: Date.UTC(2099, 0, 1) })

describe('filterRecent (Property 12)', () => {
  it('returns exactly the supported records dated within [now - window, now], in input order', () => {
    fc.assert(
      fc.property(
        fc.array(recordArb, { maxLength: 30 }),
        fc.integer({ min: 1, max: 365 }),
        nowArb,
        (records, windowDays, nowMs) => {
          const startMs = nowMs - windowDays * DAY
          const supported = new Set<string>(SUPPORTED_METADATA_TYPES)

          const items: OrgChange[] = []
          const expected: OrgChange[] = []
          records.forEach((r, i) => {
            const time = r.date.valid ? (r.date.anchor === 'now' ? nowMs : startMs) + r.date.delta : NaN
            const item: OrgChange = {
              id: `${r.type}:Item${i}`,
              type: r.type,
              name: `Item${i}`,
              modifiedBy: 'Ada Lovelace',
              lastModified: r.date.valid ? new Date(time).toISOString() : r.date.text,
              kind: r.kind,
              namespace: null,
              displayName: `Item${i}`,
              installed: false,
            }
            items.push(item)
            if (supported.has(r.type) && r.date.valid && time >= startMs && time <= nowMs) {
              expected.push(item)
            }
          })

          const result = filterRecent(items, windowDays, new Date(nowMs))
          expect(result.map((c) => c.id)).toEqual(expected.map((c) => c.id))
          // The same record objects are returned, unchanged.
          result.forEach((c, i) => expect(c).toBe(expected[i]))
        },
      ),
      { numRuns: 300 },
    )
  })
})
