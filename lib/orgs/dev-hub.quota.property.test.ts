import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { creationGate, quotaView, type QuotaLimit } from './dev-hub'
import type { ScratchQuota } from './gateway'

// Feature: org-lifecycle-management, Property 11: Quota view and creation gate
// **Validates: Requirements 4.2, 4.6, 6.9**

/** One limit with 0 <= remaining <= max; biased toward remaining = 0 and remaining = max. */
const limit = fc.nat({ max: 1000 }).chain((max) =>
  fc
    .oneof(fc.constant(0), fc.constant(max), fc.integer({ min: 0, max }))
    .map((remaining) => ({ max, remaining })),
)

const quota: fc.Arbitrary<ScratchQuota> = fc.record({ active: limit, daily: limit })

describe('Property 11: quota view and creation gate', () => {
  it('quotaView reports used = max - remaining and keeps max and remaining', () => {
    fc.assert(
      fc.property(quota, (q) => {
        const view = quotaView(q)
        for (const name of ['active', 'daily'] as const) {
          expect(view[name]).toEqual({
            max: q[name].max,
            remaining: q[name].remaining,
            used: q[name].max - q[name].remaining,
          })
        }
      }),
      { numRuns: 200 },
    )
  })

  it('creationGate allows iff both remaining > 0, else names exactly the exhausted limits, active first', () => {
    fc.assert(
      fc.property(quota, (q) => {
        const gate = creationGate(q)
        const expected: QuotaLimit[] = []
        if (q.active.remaining === 0) expected.push('active')
        if (q.daily.remaining === 0) expected.push('daily')

        if (expected.length === 0) {
          expect(gate).toEqual({ allowed: true })
          return
        }
        expect(gate.allowed).toBe(false)
        if (gate.allowed) return
        expect(gate.exhausted).toEqual(expected)
        expect(gate.message).toContain(expected.includes('active') ? 'active' : 'daily')
        if (!expected.includes('active')) expect(gate.message).not.toContain('active')
        if (!expected.includes('daily')) expect(gate.message).not.toContain('daily')
      }),
      { numRuns: 200 },
    )
  })
})
