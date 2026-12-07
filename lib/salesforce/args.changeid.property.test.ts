import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { formatChangeId, isValidMetadataId, parseChangeId } from './args'
// Feature: salesforce-cli-integration, Property 6
// Change ids round-trip and only safe ids validate.
// **Validates: Requirements 4.3, 7.7**

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'.split('')
const DIGITS = '0123456789'.split('')

const fromChars = (chars: string[], maxLength: number) =>
  fc.array(fc.constantFrom(...chars), { maxLength }).map((cs) => cs.join(''))

/** Metadata type name: a letter followed by letters and digits. */
const typeName = fc
  .tuple(fc.constantFrom(...LETTERS), fromChars([...LETTERS, ...DIGITS], 30))
  .map(([first, rest]) => first + rest)

/** Full name: first char is a letter, digit, or `_`; the rest may add `.`, `/`, `-`. */
const fullName = fc
  .tuple(
    fc.constantFrom(...LETTERS, ...DIGITS, '_'),
    fromChars([...LETTERS, ...DIGITS, '_', '.', '/', '-'], 60),
  )
  .map(([first, rest]) => first + rest)

const UNSAFE = [' ', '"', "'", ';', '|', '&', '$', '`', '\n']

describe('Property 6: change ids round-trip and only safe ids validate', () => {
  it('parseChangeId(formatChangeId(t, n)) returns { type: t, fullName: n } and the id validates', () => {
    fc.assert(
      fc.property(typeName, fullName, (t, n) => {
        const id = formatChangeId(t, n)
        expect(isValidMetadataId(id)).toBe(true)
        expect(parseChangeId(id)).toEqual({ type: t, fullName: n })
      }),
      { numRuns: 200 },
    )
  })

  it('rejects any string containing a space, quote, ;, |, &, $, backtick, or newline', () => {
    fc.assert(
      fc.property(
        fc.string({ maxLength: 40 }),
        fc.constantFrom(...UNSAFE),
        fc.string({ maxLength: 40 }),
        (before, bad, after) => {
          const value = before + bad + after
          expect(isValidMetadataId(value)).toBe(false)
          expect(parseChangeId(value)).toBeNull()
        },
      ),
      { numRuns: 200 },
    )
  })

  it('rejects any otherwise-valid id embedding an unsafe character', () => {
    fc.assert(
      fc.property(
        typeName,
        fullName,
        fc.constantFrom(...UNSAFE),
        fc.nat(),
        (t, n, bad, pos) => {
          const id = formatChangeId(t, n)
          const at = pos % (id.length + 1)
          const value = id.slice(0, at) + bad + id.slice(at)
          expect(isValidMetadataId(value)).toBe(false)
        },
      ),
      { numRuns: 200 },
    )
  })

  it('rejects any string starting with -', () => {
    fc.assert(
      fc.property(fc.oneof(fc.string({ maxLength: 60 }), typeName.chain((t) => fullName.map((n) => formatChangeId(t, n)))), (rest) => {
        const value = '-' + rest
        expect(isValidMetadataId(value)).toBe(false)
        expect(parseChangeId(value)).toBeNull()
      }),
      { numRuns: 200 },
    )
  })
})
