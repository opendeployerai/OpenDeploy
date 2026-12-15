import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { validateSandboxName } from './validate'

/**
 * Feature: org-lifecycle-management
 *
 * **Property 4: Sandbox_Name validation**
 * For all strings `n` and lists of existing sandbox names `E`,
 * `validateSandboxName(n, E)` accepts `n` if and only if `n` matches
 * `^[A-Za-z][A-Za-z0-9]{0,9}$` and no element of `E` equals `n` ignoring case.
 *
 * **Validates: Requirements 10.4**
 */

const NAME_PATTERN = /^[A-Za-z][A-Za-z0-9]{0,9}$/

const letter = fc.constantFrom(...'abcmxyzABCMXYZ'.split(''))
const alnum = fc.constantFrom(...'aqzAQZ0159'.split(''))
const badChar = fc.constantFrom(' ', '_', '-', '.', '@', '"', ';', '$', '\t', '\n', 'é', 'ß', '\u212A', '日', '😀')

/** Valid Sandbox_Names of length 1 to 10. */
const validName = fc
  .tuple(letter, fc.array(alnum, { maxLength: 9 }))
  .map(([first, rest]) => first + rest.join(''))

/** Strings near the rule boundaries. */
const nearName = fc.oneof(
  fc.constant(''),
  // starts with a digit
  fc.tuple(fc.constantFrom('0', '7', '9'), fc.array(alnum, { maxLength: 9 })).map(([f, r]) => f + r.join('')),
  // one forbidden character inserted
  fc.tuple(validName, badChar, fc.nat()).map(([n, bad, i]) => {
    const at = i % (n.length + 1)
    return n.slice(0, at) + bad + n.slice(at)
  }),
  // 10 to 14 characters, straddling the length limit
  fc.tuple(letter, fc.array(alnum, { minLength: 9, maxLength: 13 })).map(([f, r]) => f + r.join('')),
  fc.string({ maxLength: 14 }),
)

const anyName = fc.oneof(validName, nearName)

/** Changes the case of some characters so the result equals `s` ignoring case. */
function recase(s: string, flips: readonly boolean[]): string {
  return s
    .split('')
    .map((c, i) => (flips[i % Math.max(flips.length, 1)] ? (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()) : c))
    .join('')
}

/** A candidate name and an existing list that sometimes holds a case variant of it. */
const scenario = fc
  .tuple(
    anyName,
    fc.array(fc.oneof(validName, fc.string({ maxLength: 12 })), { maxLength: 6 }),
    fc.boolean(),
    fc.array(fc.boolean(), { minLength: 1, maxLength: 10 }),
    fc.nat(),
  )
  .map(([name, others, includeVariant, flips, pos]) => {
    if (!includeVariant) return { name, existing: others }
    const copy = [...others]
    copy.splice(pos % (copy.length + 1), 0, recase(name, flips))
    return { name, existing: copy }
  })

const equalsIgnoringCase = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

describe('Property 4: Sandbox_Name validation', () => {
  it('accepts exactly the well-formed names not already used ignoring case, and names the broken rule otherwise', () => {
    fc.assert(
      fc.property(scenario, ({ name, existing }) => {
        const result = validateSandboxName(name, existing)
        const wellFormed = NAME_PATTERN.test(name)
        const taken = existing.some((e) => equalsIgnoringCase(e, name))

        expect(result.ok).toBe(wellFormed && !taken)
        if (result.ok) {
          expect(result.value).toBe(name)
        } else {
          expect(result.rule).toBe(wellFormed ? 'duplicate' : 'format')
          expect(result.message.length).toBeGreaterThan(0)
        }
      }),
      { numRuns: 300 },
    )
  })

  it('rejects any case variant of an existing name as a duplicate', () => {
    fc.assert(
      fc.property(validName, fc.array(fc.boolean(), { minLength: 1, maxLength: 10 }), (name, flips) => {
        const variant = recase(name, flips)
        const result = validateSandboxName(name, [variant])
        expect(result.ok).toBe(false)
        if (!result.ok) {
          expect(result.rule).toBe('duplicate')
          expect(result.message).toContain(variant)
        }
      }),
      { numRuns: 100 },
    )
  })
})
