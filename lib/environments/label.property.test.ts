import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { LABEL_MAX_LENGTH, validateLabel, type LabelRule } from './registry'

// Feature: salesforce-cli-integration, Property 9
// Environment labels are validated by explicit rules.
// **Validates: Requirements 6.3**

/** Surrounding whitespace that `trim()` removes. */
const padding = fc.stringMatching(/^[ \t\n]{0,3}$/)

/**
 * Label bodies from a small mixed-case alphabet with inner spaces, with
 * lengths clustered around the 40-character limit so that the empty,
 * at-limit, and over-limit cases all come up often.
 */
const body = fc.oneof(
  fc.stringMatching(/^[aAbB ]{0,6}$/),
  fc.integer({ min: LABEL_MAX_LENGTH - 2, max: LABEL_MAX_LENGTH + 2 }).chain((n) =>
    fc.stringMatching(new RegExp(`^[aAbB][aAbB ]{${n - 2}}[aAbB]$`)),
  ),
)

const label = fc.tuple(padding, body, padding).map(([before, core, after]) => before + core + after)

/** Flips the case of every letter, so the result differs only in case. */
const swapCase = (s: string) =>
  s.replace(/[a-z]/gi, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()))

/**
 * A candidate label and a list of existing labels. Half the time the list
 * includes a case-flipped copy of the candidate's trimmed text, so duplicates
 * are common.
 */
const scenario = fc
  .tuple(label, fc.array(label, { maxLength: 5 }), fc.boolean(), fc.nat())
  .map(([candidate, others, includeClash, at]) => {
    const existing = [...others]
    if (includeClash) existing.splice(at % (existing.length + 1), 0, swapCase(candidate.trim()))
    return { candidate, existing }
  })

/** The oracle: the first rule broken, or null when the label is accepted. */
function expectedRule(candidate: string, existing: readonly string[]): LabelRule | null {
  const trimmed = candidate.trim()
  if (trimmed.length === 0) return 'empty'
  if (trimmed.length > LABEL_MAX_LENGTH) return 'too_long'
  if (existing.some((other) => other.trim().toLowerCase() === trimmed.toLowerCase())) return 'duplicate'
  return null
}

describe('Property 9: Environment labels are validated by explicit rules', () => {
  it('accepts exactly the trimmed 1–40 character labels that match no existing label ignoring case', () => {
    fc.assert(
      fc.property(scenario, ({ candidate, existing }) => {
        const result = validateLabel(candidate, existing)
        const rule = expectedRule(candidate, existing)
        if (rule === null) {
          expect(result).toEqual({ ok: true, label: candidate.trim() })
        } else {
          expect(result.ok).toBe(false)
          if (!result.ok) {
            expect(result.rule).toBe(rule)
            expect(result.message.length).toBeGreaterThan(0)
          }
        }
      }),
      { numRuns: 200 },
    )
  })
})
