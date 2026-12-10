// Feature: desktop-and-npm-distribution, Property 12: Release version validator accepts exactly valid SemVer
// **Validates: Requirements 13.4**
//
// Valid versions are built from SemVer 2.0.0 grammar pieces (numeric
// identifiers without leading zeros, alphanumeric prerelease identifiers with
// at least one non-digit). Malformed versions take a valid version and apply
// one breaking mutation: leading `v`, build metadata, a leading zero, a
// missing or extra core part, an empty identifier, surrounding whitespace, or
// a character outside `[0-9A-Za-z-]`.
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { isValidReleaseVersion } from './release.mjs'

const RUNS = 200

const DIGITS = '0123456789'.split('')
const LETTERS_HYPHEN = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ-'.split('')
const ALNUM_HYPHEN = [...DIGITS, ...LETTERS_HYPHEN]

// `0` or a number with no leading zero, including values past 2^53.
const numericIdArb = fc.oneof(
  fc.nat({ max: 1000 }).map(String),
  // BigInt() calls instead of literals: tsconfig targets ES6. Max is 10^30.
  fc.bigInt({ min: BigInt(1), max: BigInt(`1${'0'.repeat(30)}`) }).map(String),
)

// Alphanumeric identifier: digits, then at least one letter or hyphen, then anything.
const alnumIdArb = fc
  .tuple(
    fc.string({ unit: fc.constantFrom(...DIGITS), maxLength: 3 }),
    fc.constantFrom(...LETTERS_HYPHEN),
    fc.string({ unit: fc.constantFrom(...ALNUM_HYPHEN), maxLength: 6 }),
  )
  .map(([a, b, c]) => a + b + c)

const prereleaseIdArb = fc.oneof(numericIdArb, alnumIdArb)

const coreArb = fc.tuple(numericIdArb, numericIdArb, numericIdArb)
const prereleaseArb = fc.array(prereleaseIdArb, { minLength: 1, maxLength: 4 })

type Parts = { core: [string, string, string]; pre: string[] | null }

const partsArb: fc.Arbitrary<Parts> = fc.record({
  core: coreArb,
  pre: fc.option(prereleaseArb, { nil: null }),
})

function render({ core, pre }: Parts): string {
  return core.join('.') + (pre ? `-${pre.join('.')}` : '')
}

const validArb = partsArb.map(render)

const nonZeroDigitsArb = fc.nat({ max: 999 }).map((n) => String(n))
const badCharArb = fc.constantFrom('_', '+', '!', ' ', '/', 'é', '\u0000', '\n', '#')
const whitespaceArb = fc.constantFrom(' ', '\t', '\n', '\r\n')

const malformedArb: fc.Arbitrary<string> = fc.oneof(
  // Leading `v`.
  validArb.map((v) => `v${v}`),
  // Build metadata.
  fc
    .tuple(validArb, fc.string({ unit: fc.constantFrom(...ALNUM_HYPHEN, '.'), maxLength: 8 }))
    .map(([v, b]) => `${v}+${b}`),
  // Leading zero in a core part.
  fc
    .tuple(partsArb, fc.integer({ min: 0, max: 2 }), nonZeroDigitsArb)
    .map(([p, i, d]) => {
      const core = [...p.core] as Parts['core']
      core[i] = `0${d}`
      return render({ ...p, core })
    }),
  // Leading zero in a numeric prerelease identifier.
  fc
    .tuple(coreArb, prereleaseArb, fc.nat(), nonZeroDigitsArb)
    .map(([core, pre, i, d]) => {
      const ids = [...pre]
      ids[i % ids.length] = `0${d}`
      return render({ core, pre: ids })
    }),
  // Missing core parts.
  fc.tuple(numericIdArb, numericIdArb).map(([a, b]) => `${a}.${b}`),
  numericIdArb,
  // Extra core part.
  fc.tuple(partsArb, numericIdArb).map(([p, x]) => render({ ...p, core: p.core }).replace(/^([^-]*)/, `$1.${x}`)),
  // Empty prerelease or empty prerelease identifier.
  coreArb.map((c) => `${c.join('.')}-`),
  fc.tuple(coreArb, prereleaseArb, fc.nat()).map(([core, pre, i]) => {
    const ids = [...pre]
    ids.splice(i % (ids.length + 1), 0, '')
    return render({ core, pre: ids })
  }),
  // Empty core part.
  fc.tuple(partsArb, fc.integer({ min: 0, max: 2 })).map(([p, i]) => {
    const core = [...p.core] as Parts['core']
    core[i] = ''
    return render({ ...p, core })
  }),
  // Surrounding whitespace.
  fc.tuple(validArb, whitespaceArb, fc.boolean()).map(([v, w, before]) => (before ? w + v : v + w)),
  // A character outside the allowed set spliced into the string.
  fc.tuple(validArb, badCharArb, fc.nat()).map(([v, c, i]) => {
    const at = i % (v.length + 1)
    return v.slice(0, at) + c + v.slice(at)
  }),
)

describe('Property 12: isValidReleaseVersion accepts exactly valid SemVer', () => {
  it('accepts every valid core with an optional prerelease', () => {
    fc.assert(
      fc.property(validArb, (v) => {
        expect(isValidReleaseVersion(v)).toBe(true)
      }),
      { numRuns: RUNS },
    )
  })

  it('rejects every malformed version string', () => {
    fc.assert(
      fc.property(malformedArb, (v) => {
        expect(isValidReleaseVersion(v)).toBe(false)
      }),
      { numRuns: RUNS * 2 },
    )
  })

  it('rejects non-string values', () => {
    fc.assert(
      fc.property(
        fc.oneof(fc.integer(), fc.double(), fc.boolean(), fc.constant(null), fc.constant(undefined), fc.object()),
        (v) => {
          expect(isValidReleaseVersion(v)).toBe(false)
        },
      ),
      { numRuns: RUNS },
    )
  })
})
