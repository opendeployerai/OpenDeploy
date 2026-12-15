import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { EXPIRING_SOON_MS, isExpiringSoon } from './dev-hub'

// Feature: org-lifecycle-management, Property 13: Expiring soon
// **Validates: Requirements 5.4**

const DAY = 24 * 60 * 60 * 1000
const MIN_T = Date.UTC(2000, 0, 1)
const MAX_T = Date.UTC(2100, 0, 1)

/** Current times between 2000 and 2100. */
const nowArb = fc.integer({ min: MIN_T, max: MAX_T })

/** Offsets from now, weighted toward the window edges (0 and 24 hours). */
const offsetArb = fc.oneof(
  fc.constantFrom(-1, 0, 1, DAY - 1, DAY, DAY + 1, -DAY, 2 * DAY),
  fc.integer({ min: -3, max: 3 }).chain((d) => fc.constant(DAY + d)),
  fc.integer({ min: -2 * DAY, max: 3 * DAY }),
  fc.integer({ min: -400 * DAY, max: 400 * DAY }),
)

/** Reference rule, written independently of the implementation. */
const oracle = (e: number, t: number): boolean => t < e && e <= t + 24 * 60 * 60 * 1000

/** YYYY-MM-DD in UTC for an epoch ms value. */
const dateOnly = (ms: number): string => new Date(ms).toISOString().slice(0, 10)

/** Midnight UTC at the start of the given YYYY-MM-DD. */
const midnightUtc = (s: string): number => {
  const [y, m, d] = s.split('-').map(Number)
  return Date.UTC(y, m - 1, d)
}

describe('Property 13: Expiring soon', () => {
  it('uses a 24 hour window', () => {
    expect(EXPIRING_SOON_MS).toBe(DAY)
  })

  it('epoch ms expiration: true iff now < e <= now + 24h', () => {
    fc.assert(
      fc.property(nowArb, offsetArb, (now, off) => {
        const e = now + off
        expect(isExpiringSoon(e, now)).toBe(oracle(e, now))
      }),
      { numRuns: 300 },
    )
  })

  it('ISO date-time string expiration matches the same rule', () => {
    fc.assert(
      fc.property(nowArb, offsetArb, (now, off) => {
        const e = now + off
        expect(isExpiringSoon(new Date(e).toISOString(), now)).toBe(oracle(e, now))
      }),
      { numRuns: 300 },
    )
  })

  it('date-only YYYY-MM-DD expiration is midnight UTC of that day', () => {
    fc.assert(
      fc.property(nowArb, offsetArb, (now, off) => {
        const s = dateOnly(now + off)
        const e = midnightUtc(s)
        expect(isExpiringSoon(s, now)).toBe(oracle(e, now))
        // Exact edges for this date: just inside and just outside the window.
        expect(isExpiringSoon(s, e - DAY)).toBe(true)
        expect(isExpiringSoon(s, e - DAY - 1)).toBe(false)
        expect(isExpiringSoon(s, e - 1)).toBe(true)
        expect(isExpiringSoon(s, e)).toBe(false)
      }),
      { numRuns: 200 },
    )
  })

  it('null, undefined, and unparseable values are never expiring soon', () => {
    const bad = fc.oneof(
      fc.constant(null),
      fc.constant(undefined),
      fc.constant(''),
      fc.constant(Number.NaN),
      fc.constant(Number.POSITIVE_INFINITY),
      fc.constantFrom('not a date', 'soon', '2024-13-45', 'tomorrow', '--'),
      fc.stringMatching(/^[a-z ]{1,12}$/).filter((s) => Number.isNaN(Date.parse(s))),
    )
    fc.assert(
      fc.property(bad, nowArb, (value, now) => {
        expect(isExpiringSoon(value, now)).toBe(false)
      }),
      { numRuns: 200 },
    )
  })
})
