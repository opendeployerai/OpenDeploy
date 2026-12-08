import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { STORY_TITLE_MAX, validateStoryTitle } from './stories'

// Feature: local-projects-and-version-control, Property 30
// Story titles are validated by explicit rules: accepted iff the trimmed title
// is 1–80 characters; a rejection is reported as `invalid_title` with its rule.
// **Validates: Requirements 19.2**

/** Whitespace that String.prototype.trim removes. */
const wsArb = fc.string({ unit: fc.constantFrom(' ', '\t', '\n', '\r', '\u00a0', '\u3000'), maxLength: 6 })

/** Bodies that cluster around the 0/1 and 80/81 length boundaries. */
const bodyArb = fc.oneof(
  fc.string({ maxLength: 120 }),
  fc.string({ minLength: STORY_TITLE_MAX - 2, maxLength: STORY_TITLE_MAX + 2 }),
  fc.string({ unit: 'binary', maxLength: 50 }),
  fc.constant(''),
)

const titleArb = fc.tuple(wsArb, bodyArb, wsArb).map(([pre, body, post]) => pre + body + post)

describe('Property 30: story titles are validated by explicit rules', () => {
  it('accepts iff the trimmed title is 1–80 chars, otherwise invalid_title with the matching rule', () => {
    fc.assert(
      fc.property(titleArb, (title) => {
        const trimmed = title.trim()
        const result = validateStoryTitle(title)
        const expectOk = trimmed.length >= 1 && trimmed.length <= STORY_TITLE_MAX

        expect(result.ok).toBe(expectOk)
        if (result.ok) {
          expect(result.title).toBe(trimmed)
        } else {
          expect(result.reason).toBe('invalid_title')
          expect(result.rule).toBe(trimmed.length === 0 ? 'empty' : 'too_long')
          expect(result.message.length).toBeGreaterThan(0)
        }
      }),
      { numRuns: 300 },
    )
  })

  it('pins the boundaries at 0, 1, 80, and 81 characters', () => {
    expect(STORY_TITLE_MAX).toBe(80)
    expect(validateStoryTitle('   ')).toMatchObject({ ok: false, reason: 'invalid_title', rule: 'empty' })
    expect(validateStoryTitle(' a ')).toEqual({ ok: true, title: 'a' })
    expect(validateStoryTitle(` ${'x'.repeat(80)} `)).toEqual({ ok: true, title: 'x'.repeat(80) })
    expect(validateStoryTitle('x'.repeat(81))).toMatchObject({ ok: false, reason: 'invalid_title', rule: 'too_long' })
  })
})
