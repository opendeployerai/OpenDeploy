// Feature: desktop-and-npm-distribution, Property 14: Checksum file round trip
// **Validates: Requirements 16.10**
//
// Valid checksum maps pair non-empty file names without line breaks (including
// names with spaces, leading `*`, and non-ASCII characters) with 64-digit
// lowercase hex SHA-256 values. Rendering then parsing must give back the same
// entries in the same order.
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { parseChecksums, renderChecksums } from './release.mjs'

const RUNS = 200

const hashArb = fc.string({ unit: fc.constantFrom(...'0123456789abcdef'.split('')), minLength: 64, maxLength: 64 })

const NAME_CHARS = 'abcXYZ019-_.+ *()[]é漢'.split('')
const nameArb = fc.oneof(
  fc.string({ unit: fc.constantFrom(...NAME_CHARS), minLength: 1, maxLength: 24 }),
  fc.string({ unit: 'grapheme', minLength: 1, maxLength: 24 }).filter((s) => !/[\r\n]/.test(s)),
)

const mapArb = fc
  .uniqueArray(fc.tuple(nameArb, hashArb), { selector: ([name]) => name, maxLength: 12 })
  .map((entries) => new Map(entries))

describe('Property 14: checksum file round trip', () => {
  it('parseChecksums(renderChecksums(map)) equals map, preserving order', () => {
    fc.assert(
      fc.property(mapArb, (map) => {
        const parsed = parseChecksums(renderChecksums(map))
        expect([...parsed.entries()]).toEqual([...map.entries()])
      }),
      { numRuns: RUNS },
    )
  })
})
