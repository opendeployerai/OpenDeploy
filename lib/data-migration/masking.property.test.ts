/**
 * Property 9: Masking strategies.
 *
 * **Validates: Requirements 5.2, 5.3, 5.4, 5.5, 5.7**
 *
 * For all strings `v`, source ids `s`, and lengths `L ≥ 1`: `scramble` returns
 * a string of the same length (before truncation) where each letter keeps its
 * case, each digit stays a digit, and every other character is unchanged.
 * `masked_email` returns `masked+${s.toLowerCase()}@example.invalid` for
 * non-blank `v`. `fixed` returns its value for non-blank `v`. `blank` returns
 * the empty string. Every result has at most `L` characters.
 *
 * Implementation choices checked here: a blank (empty or whitespace) source
 * value gives '' under `fixed` and `masked_email`; upper- and title-case
 * letters scramble to A-Z, other letters to a-z, decimal digits to 0-9; the
 * cut to `L` never splits a surrogate pair.
 */
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { applyMask, maskedEmail, scramble, truncateToLength, type RandomSource } from './masking'
import type { MaskingRule } from './types'

const RUNS = { numRuns: 200 }

/** A deterministic `RandomSource` that cycles through `values` (each in [0, 1)). */
function seqRandom(values: readonly number[]): RandomSource {
  let i = 0
  return () => {
    const v = values.length === 0 ? 0 : values[i % values.length]
    i++
    return v
  }
}

const randomValues = fc.array(fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true }), {
  minLength: 1,
  maxLength: 16,
})

/** Characters that exercise each scramble class, including non-BMP ones. */
const specialChar = fc.constantFrom(
  'A', 'z', '0', '9', 'ǅ', 'ß', 'ª', 'É', 'é', 'Ж', 'ж', '日', '١', '٣',
  '𝐀', '𝐚', '𝟎', '😀', ' ', '\t', '\n', '-', '@', '.', '\uFEFF', '\u00A0',
)
const valueUnit = fc.oneof(specialChar, fc.string({ unit: 'binary', minLength: 1, maxLength: 1 }))
const value = fc.string({ unit: valueUnit, maxLength: 20 })
const blankValue = fc.string({ unit: fc.constantFrom(' ', '\t', '\n', '\r', '\u00A0', '\uFEFF', '\u2003'), maxLength: 6 })
const nonBlankValue = value.filter((v) => v.trim() !== '')
const sourceId = fc.oneof(
  fc.stringMatching(/^[a-zA-Z0-9]{15}$/),
  fc.stringMatching(/^[a-zA-Z0-9]{18}$/),
  fc.string({ unit: valueUnit, minLength: 1, maxLength: 20 }),
)
const maxLength = fc.integer({ min: 1, max: 60 })
const fixedValue = fc.string({ unit: valueUnit, maxLength: 30 })
const rule: fc.Arbitrary<MaskingRule> = fc.oneof(
  fixedValue.map((v) => ({ kind: 'fixed' as const, value: v })),
  fc.constant({ kind: 'scramble' as const }),
  fc.constant({ kind: 'masked_email' as const }),
  fc.constant({ kind: 'blank' as const }),
)

const isUpperOrTitle = (ch: string) => /\p{Lu}|\p{Lt}/u.test(ch)
const isLetter = (ch: string) => /\p{L}/u.test(ch)
const isDigit = (ch: string) => /\p{Nd}/u.test(ch)

/** Checks `out` against `v` code point by code point (R5.3). */
function expectScrambleShape(v: string, out: string): void {
  expect(out.length).toBe(v.length)
  let pos = 0
  for (const ch of v) {
    const piece = out.slice(pos, pos + ch.length)
    pos += ch.length
    if (isUpperOrTitle(ch)) expect(piece).toMatch(/^[A-Z]+$/)
    else if (isLetter(ch)) expect(piece).toMatch(/^[a-z]+$/)
    else if (isDigit(ch)) expect(piece).toMatch(/^[0-9]+$/)
    else expect(piece).toBe(ch)
  }
}

/** The cut result is a prefix, at most `L` long, never splitting a pair (R5.7). */
function expectTruncated(full: string, out: string, L: number): void {
  expect(out.length).toBeLessThanOrEqual(L)
  expect(full.startsWith(out)).toBe(true)
  if (full.length <= L) {
    expect(out).toBe(full)
    return
  }
  expect(out.length).toBeGreaterThanOrEqual(L - 1)
  if (out.length > 0) {
    const last = out.charCodeAt(out.length - 1)
    expect(last >= 0xd800 && last <= 0xdbff).toBe(false)
  }
  if (out.length === L - 1) {
    // Dropped exactly one unit only because it was the high half of a pair.
    const dropped = full.charCodeAt(L - 1)
    expect(dropped >= 0xd800 && dropped <= 0xdbff).toBe(true)
  }
}

describe('Property 9: Masking strategies', () => {
  it('scramble keeps length, case class, digit class, and every other character', () => {
    fc.assert(
      fc.property(value, randomValues, (v, rs) => {
        expectScrambleShape(v, scramble(v, seqRandom(rs)))
      }),
      RUNS,
    )
  })

  it('scramble under applyMask is the scramble cut to L', () => {
    fc.assert(
      fc.property(value, sourceId, maxLength, randomValues, (v, s, L, rs) => {
        const full = scramble(v, seqRandom(rs))
        const out = applyMask({ kind: 'scramble' }, v, s, L, seqRandom(rs))
        expect(out).toBe(truncateToLength(full, L))
        expectTruncated(full, out, L)
        expectScrambleShape(v, applyMask({ kind: 'scramble' }, v, s, null, seqRandom(rs)))
      }),
      RUNS,
    )
  })

  it('masked_email gives masked+<lower-case id>@example.invalid for non-blank values', () => {
    fc.assert(
      fc.property(nonBlankValue, sourceId, maxLength, randomValues, (v, s, L, rs) => {
        const full = `masked+${s.toLowerCase()}@example.invalid`
        expect(maskedEmail(s)).toBe(full)
        expect(applyMask({ kind: 'masked_email' }, v, s, null, seqRandom(rs))).toBe(full)
        expectTruncated(full, applyMask({ kind: 'masked_email' }, v, s, L, seqRandom(rs)), L)
      }),
      RUNS,
    )
  })

  it('fixed gives the rule value for non-blank values', () => {
    fc.assert(
      fc.property(fixedValue, nonBlankValue, sourceId, maxLength, randomValues, (fixed, v, s, L, rs) => {
        const r: MaskingRule = { kind: 'fixed', value: fixed }
        expect(applyMask(r, v, s, null, seqRandom(rs))).toBe(fixed)
        expectTruncated(fixed, applyMask(r, v, s, L, seqRandom(rs)), L)
      }),
      RUNS,
    )
  })

  it('fixed and masked_email keep a blank source value blank', () => {
    fc.assert(
      fc.property(fixedValue, blankValue, sourceId, fc.option(maxLength, { nil: null }), randomValues, (fixed, v, s, L, rs) => {
        expect(applyMask({ kind: 'fixed', value: fixed }, v, s, L, seqRandom(rs))).toBe('')
        expect(applyMask({ kind: 'masked_email' }, v, s, L, seqRandom(rs))).toBe('')
      }),
      RUNS,
    )
  })

  it('blank gives the empty string for every value', () => {
    fc.assert(
      fc.property(value, sourceId, fc.option(maxLength, { nil: null }), randomValues, (v, s, L, rs) => {
        expect(applyMask({ kind: 'blank' }, v, s, L, seqRandom(rs))).toBe('')
      }),
      RUNS,
    )
  })

  it('every rule gives at most L characters and never ends in a lone high surrogate', () => {
    fc.assert(
      fc.property(rule, value, sourceId, maxLength, randomValues, (r, v, s, L, rs) => {
        const full = applyMask(r, v, s, null, seqRandom(rs))
        const out = applyMask(r, v, s, L, seqRandom(rs))
        expectTruncated(full, out, L)
      }),
      RUNS,
    )
  })
})
