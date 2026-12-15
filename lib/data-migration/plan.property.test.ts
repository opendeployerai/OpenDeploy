import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { validatePlanName } from './plan'

const whitespace = fc.constantFrom(' ', '\t', '\n', '\r', '\u00a0', '\u2003')
const padding = fc.array(whitespace, { maxLength: 4 }).map((chars) => chars.join(''))

/** Name bodies of 0 to 100 characters, so lengths around the 80 limit are common. */
const body = fc.oneof(
  fc.string({ maxLength: 100 }),
  fc
    .array(fc.constantFrom('a', 'B', 'z', 'Q', ' ', '-', '1', 'é', 'É', '\u{1F600}'), { maxLength: 100 })
    .map((chars) => chars.join('')),
  fc.integer({ min: 75, max: 85 }).map((n) => 'x'.repeat(n)),
)

const padded = (core: fc.Arbitrary<string>) =>
  fc.tuple(padding, core, padding).map(([before, middle, after]) => before + middle + after)

/** Re-pads a name and flips the case of each character at random. */
function variantOf(name: string): fc.Arbitrary<string> {
  return fc
    .tuple(padding, fc.array(fc.boolean(), { minLength: name.length, maxLength: name.length }), padding)
    .map(([before, flips, after]) => {
      const core = [...name.trim()]
        .map((ch, i) => (flips[i % flips.length] ? ch.toUpperCase() : ch.toLowerCase()))
        .join('')
      return before + core + after
    })
}

/** A name and a list of other plan names, which may contain a case or spacing variant of the name. */
const nameAndExisting = padded(body).chain((name) =>
  fc
    .tuple(
      fc.array(padded(body), { maxLength: 5 }),
      fc.option(variantOf(name), { nil: undefined }),
      fc.nat(),
    )
    .map(([others, variant, at]) => {
      const existing = [...others]
      if (variant !== undefined) existing.splice(at % (existing.length + 1), 0, variant)
      return { name, existing }
    }),
)

describe('validatePlanName properties', () => {
  // Feature: bulk-data-migration, Property 1: Plan name validation
  // **Validates: Requirements 1.3**
  it('accepts a name exactly when its trimmed form has 1 to 80 characters and no other name matches it ignoring case and surrounding spaces', () => {
    fc.assert(
      fc.property(nameAndExisting, ({ name, existing }) => {
        const trimmed = name.trim()
        const key = trimmed.toLowerCase()
        const expected =
          trimmed.length >= 1 &&
          trimmed.length <= 80 &&
          !existing.some((other) => other.trim().toLowerCase() === key)

        const result = validatePlanName(name, existing)
        expect(result.ok).toBe(expected)
        if (result.ok) expect(result.value).toBe(trimmed)
      }),
      { numRuns: 200 },
    )
  })
})
