import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { MAX_PROJECT_LABEL_LENGTH, validateProjectLabel } from './registry'

// Feature: local-projects-and-version-control, Property 3
// Project labels are validated by explicit rules: a label is accepted if and
// only if its trimmed form is 1–40 characters and matches no existing label
// case-insensitively; a rejection names the first rule broken.
// **Validates: Requirements 1.4**

const RUNS = { numRuns: 200 }

/** Leading/trailing padding drawn from common whitespace characters. */
const padding = fc.stringMatching(/^[ \t\n\r]{0,4}$/)

/** Label text with no edge whitespace, lengths spread across the 40-char boundary. */
const core = fc
  .oneof(
    fc.stringMatching(/^[A-Za-z0-9_-]{1,45}$/),
    fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,48}[A-Za-z0-9]$/),
    fc.string({ minLength: 1, maxLength: 50 }),
  )
  .map((s) => s.trim())

/** Randomly flips the case of each character. */
const recase = (s: string) =>
  fc
    .array(fc.boolean(), { minLength: s.length, maxLength: s.length })
    .map((flips) => [...s].map((ch, i) => (flips[i] ? ch.toUpperCase() : ch.toLowerCase())).join(''))

const padded = (s: string) => fc.tuple(padding, padding).map(([a, b]) => `${a}${s}${b}`)

/**
 * A label plus existing labels. Half the time the label is a re-cased,
 * re-padded copy of one existing label so the duplicate rule is exercised.
 */
const scenario = fc
  .tuple(core, fc.array(core, { maxLength: 5 }), fc.boolean(), fc.nat())
  .chain(([own, others, copy, pick]) => {
    const base = copy && others.length > 0 ? others[pick % others.length] : own
    return fc.record({
      label: recase(base).chain(padded),
      existing: fc.constant(others).chain((list) => fc.tuple(...list.map(padded))),
    })
  })

/** Reference model written directly from the property statement. */
function expected(label: string, existing: string[]) {
  const t = label.trim()
  if (t.length === 0) return { ok: false, rule: 'empty' } as const
  if (t.length > MAX_PROJECT_LABEL_LENGTH) return { ok: false, rule: 'too_long' } as const
  if (existing.some((e) => e.trim().toLowerCase() === t.toLowerCase())) return { ok: false, rule: 'duplicate' } as const
  return { ok: true, label: t } as const
}

describe('Property 3: project labels are validated by explicit rules', () => {
  it('accepts iff the trimmed label is 1–40 chars and unique ignoring case; rejections name the first broken rule', () => {
    fc.assert(
      fc.property(scenario, ({ label, existing }) => {
        expect(validateProjectLabel(label, existing)).toEqual(expected(label, existing))
      }),
      RUNS,
    )
  })

  it('rejects whitespace-only labels as empty, even when they would also be duplicates', () => {
    fc.assert(
      fc.property(padding, fc.array(padding, { maxLength: 3 }), (label, existing) => {
        expect(validateProjectLabel(label, existing)).toEqual({ ok: false, rule: 'empty' })
      }),
      RUNS,
    )
  })

  it('reports too_long before duplicate for over-length labels', () => {
    const long = fc.stringMatching(/^[A-Za-z0-9]{41,60}$/)
    fc.assert(
      fc.property(long, padding, (label, pad) => {
        const result = validateProjectLabel(`${pad}${label}${pad}`, [label.toLowerCase()])
        expect(result).toEqual({ ok: false, rule: 'too_long' })
      }),
      RUNS,
    )
  })

  it('accepts exactly 40 characters after trimming and returns the trimmed label', () => {
    const exact = fc.stringMatching(/^[A-Za-z0-9]{40}$/)
    fc.assert(
      fc.property(exact, padding, padding, (label, a, b) => {
        expect(validateProjectLabel(`${a}${label}${b}`, [])).toEqual({ ok: true, label })
      }),
      RUNS,
    )
  })
})
