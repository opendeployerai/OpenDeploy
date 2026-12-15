import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { checkTypedConfirmation } from './validate'

// Feature: org-lifecycle-management, Property 20: Typed confirmation
// **Validates: Requirements 11.1, 11.5, 11.9**
//
// For all pairs of strings (typed, expected), checkTypedConfirmation passes if
// and only if typed === expected. The service-level half of the property (no
// CLI command and no Org_Operation on failure) is covered by the service tests.

/** Sandbox-name-like and username-like targets people are asked to type. */
const expectedValue = fc.oneof(
  fc.string({ maxLength: 40 }),
  fc.stringMatching(/^[A-Za-z][A-Za-z0-9]{0,9}$/),
  fc.emailAddress(),
)

/** Near misses: case changes, surrounding whitespace, one character added, removed, or changed. */
function nearMiss(expected: string): fc.Arbitrary<string> {
  const variants: fc.Arbitrary<string>[] = [
    fc.constantFrom(' ', '\t', '\n', '\u00a0').map((ws) => ws + expected),
    fc.constantFrom(' ', '\t', '\n', '\u00a0').map((ws) => expected + ws),
    fc.tuple(fc.nat(), fc.string({ minLength: 1, maxLength: 1 })).map(([i, c]) => {
      const at = i % (expected.length + 1)
      return expected.slice(0, at) + c + expected.slice(at)
    }),
  ]
  if (expected.length > 0) {
    variants.push(
      fc.nat().map((i) => {
        const at = i % expected.length
        return expected.slice(0, at) + expected.slice(at + 1)
      }),
      fc.constant(expected.toUpperCase()),
      fc.constant(expected.toLowerCase()),
    )
  }
  return fc.oneof(...variants)
}

/** Pairs that are equal about a third of the time and close otherwise. */
const pair: fc.Arbitrary<[string, string]> = fc.oneof(
  expectedValue.map((e) => [e, e] as [string, string]),
  expectedValue.chain((e) => nearMiss(e).map((t) => [t, e] as [string, string])),
  fc.tuple(fc.string({ maxLength: 40 }), expectedValue),
)

describe('Property 20: Typed confirmation', () => {
  it('passes if and only if typed === expected', () => {
    fc.assert(
      fc.property(pair, ([typed, expected]) => {
        const result = checkTypedConfirmation(typed, expected)
        if (typed === expected) {
          expect(result).toEqual({ ok: true, value: typed })
        } else {
          expect(result.ok).toBe(false)
          if (!result.ok) {
            expect(result.rule).toBe('mismatch')
            expect(result.message).toContain(expected)
          }
        }
      }),
      { numRuns: 300 },
    )
  })
})
