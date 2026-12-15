import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { isSalesforceId, validateApexClassName, validateDuration } from './validate'

/**
 * Feature: org-lifecycle-management, **Property 3: Scalar input validators**
 *
 * For all integers n, validateDuration(n) accepts exactly when 1 ≤ n ≤ 30, and
 * an omitted duration resolves to 7. For all strings s, validateApexClassName(s)
 * accepts exactly when s matches ^[A-Za-z][A-Za-z0-9_]{0,254}$, and
 * isSalesforceId(s) accepts exactly when s is 15 or 18 ASCII letters and digits.
 *
 * **Validates: Requirements 6.4, 6.5, 9.3, 14.4**
 */

const RUNS = { numRuns: 300 }

// Oracles written character by character, independent of the module's regexes.
const isAsciiLetter = (c: string) => (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z')
const isAsciiDigit = (c: string) => c >= '0' && c <= '9'
const isAsciiAlnum = (c: string) => isAsciiLetter(c) || isAsciiDigit(c)

function apexOracle(s: string): boolean {
  if (s.length < 1 || s.length > 255) return false
  if (!isAsciiLetter(s[0])) return false
  return [...s].every((c) => isAsciiAlnum(c) || c === '_')
}

function sfIdOracle(s: string): boolean {
  return (s.length === 15 || s.length === 18) && [...s].every(isAsciiAlnum)
}

const letter = fc.constantFrom(...'abcxyzABCXYZ'.split(''))
const alnum = fc.constantFrom(...'aZm09Q5k'.split(''))
const apexBody = fc.constantFrom(...'aZ09_'.split(''))
const badChar = fc.constantFrom(' ', '-', '.', '$', '@', ';', '\n', '\t', '"', "'", 'é', 'İ', '日', '😀', '\u0000', '١')

function insertAt(s: string, bad: string, i: number): string {
  const at = i % (s.length + 1)
  return s.slice(0, at) + bad + s.slice(at)
}

const validApex = fc
  .tuple(letter, fc.array(apexBody, { maxLength: 254 }))
  .map(([f, r]) => f + r.join(''))

const apexCandidate = fc.oneof(
  validApex,
  fc.constant(''),
  // Bad first character.
  fc.tuple(fc.constantFrom('_', '0', '9', ' ', 'é'), fc.array(apexBody, { maxLength: 20 })).map(([f, r]) => f + r.join('')),
  // Bad character somewhere.
  fc.tuple(validApex, badChar, fc.nat()).map(([s, b, i]) => insertAt(s, b, i)),
  // Around the 255 length boundary.
  fc.tuple(letter, fc.array(apexBody, { minLength: 252, maxLength: 258 })).map(([f, r]) => f + r.join('')),
  // Trailing newline must not slip past an end anchor.
  validApex.map((s) => `${s}\n`),
  fc.string({ maxLength: 40 }),
)

const idOfLength = (min: number, max: number) =>
  fc.array(alnum, { minLength: min, maxLength: max }).map((a) => a.join(''))

const idCandidate = fc.oneof(
  idOfLength(15, 15),
  idOfLength(18, 18),
  idOfLength(0, 25),
  fc.tuple(fc.oneof(idOfLength(15, 15), idOfLength(17, 17)), badChar, fc.nat()).map(([s, b, i]) => insertAt(s, b, i)),
  fc.oneof(idOfLength(15, 15), idOfLength(18, 18)).map((s) => `${s}\n`),
  fc.string({ maxLength: 25 }),
)

describe('Property 3: Scalar input validators', () => {
  describe('validateDuration', () => {
    it('accepts an integer exactly when it is from 1 to 30, returning it unchanged', () => {
      fc.assert(
        fc.property(fc.oneof(fc.integer({ min: -5, max: 40 }), fc.integer()), (n) => {
          const result = validateDuration(n)
          expect(result.ok).toBe(n >= 1 && n <= 30)
          if (result.ok) expect(result.value).toBe(n)
          else {
            expect(result.rule).toBe('range')
            expect(result.message.length).toBeGreaterThan(0)
          }
        }),
        RUNS,
      )
    })

    it('resolves an omitted duration (undefined or null) to 7', () => {
      fc.assert(
        fc.property(fc.constantFrom(undefined, null), (n) => {
          expect(validateDuration(n)).toEqual({ ok: true, value: 7 })
        }),
        { numRuns: 100 },
      )
      expect(validateDuration()).toEqual({ ok: true, value: 7 })
    })

    it("rejects non-integers, NaN, and infinities with rule 'range'", () => {
      const nonInteger = fc.oneof(
        fc.double({ noNaN: true, noDefaultInfinity: true }).filter((d) => !Number.isInteger(d)),
        fc.double({ min: 1, max: 30, noNaN: true }).filter((d) => !Number.isInteger(d)),
        fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1.5, 29.999, 0.5),
      )
      fc.assert(
        fc.property(nonInteger, (n) => {
          const result = validateDuration(n)
          expect(result.ok).toBe(false)
          if (!result.ok) expect(result.rule).toBe('range')
        }),
        RUNS,
      )
    })
  })

  describe('validateApexClassName', () => {
    it('accepts exactly the names matching ^[A-Za-z][A-Za-z0-9_]{0,254}$', () => {
      fc.assert(
        fc.property(apexCandidate, (s) => {
          const result = validateApexClassName(s)
          expect(result.ok).toBe(apexOracle(s))
          if (result.ok) expect(result.value).toBe(s)
          else {
            expect(result.rule).toBe('format')
            expect(result.message.length).toBeGreaterThan(0)
          }
        }),
        RUNS,
      )
    })
  })

  describe('isSalesforceId', () => {
    it('accepts exactly the strings of 15 or 18 ASCII letters and digits', () => {
      fc.assert(
        fc.property(idCandidate, (s) => {
          const result = isSalesforceId(s)
          expect(result.ok).toBe(sfIdOracle(s))
          if (result.ok) expect(result.value).toBe(s)
          else expect(result.rule).toBe('format')
        }),
        RUNS,
      )
    })
  })
})
