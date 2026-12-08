import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { validateIdentity } from './vc-mode'

// Feature: local-projects-and-version-control, Property 18
// Identity input validation follows the stated rules.
// **Validates: Requirements 24.5**

const RUNS = 200

/** Characters that exercise the rules: whitespace (incl. Unicode), `@`, and ordinary text. */
const ruleChar = fc.constantFrom(' ', '\t', '\n', '\r', '\u00a0', '\u2003', '\ufeff', '@', 'a', 'Z', '0', '.', '-', 'é')

/** Strings biased toward the boundaries: blank, whitespace-only, 0/1/2+ `@`, plus arbitrary text. */
const identityString = fc.oneof(
  fc.constant(''),
  fc.array(ruleChar, { maxLength: 12 }).map((cs) => cs.join('')),
  fc.string({ maxLength: 20 }),
  fc
    .tuple(fc.string({ maxLength: 8 }), fc.string({ maxLength: 8 }))
    .map(([a, b]) => `${a.replace(/@/g, '')}@${b.replace(/@/g, '')}`),
)

const countAt = (s: string) => [...s].filter((c) => c === '@').length

describe('Property 18: identity input validation follows the stated rules', () => {
  it('accepts iff the name is non-empty after trim and the email has exactly one @, naming the failed rule', () => {
    fc.assert(
      fc.property(identityString, identityString, (name, email) => {
        const nameOk = name.trim() !== ''
        const emailOk = countAt(email) === 1
        const result = validateIdentity(name, email)

        expect(result.ok).toBe(nameOk && emailOk)
        if (result.ok) {
          expect(result.name).toBe(name.trim())
          expect(result.email).toBe(email.trim())
        } else if (!nameOk) {
          expect(result.reason).toBe('empty_name')
        } else {
          expect(result.reason).toBe('bad_email')
        }
        if (!result.ok) expect(result.message.length).toBeGreaterThan(0)
      }),
      { numRuns: RUNS },
    )
  })

  it('rejects a blank name as empty_name and a bad email as bad_email (examples)', () => {
    expect(validateIdentity('', 'a@b')).toMatchObject({ ok: false, reason: 'empty_name' })
    expect(validateIdentity(' \t\n', 'a@b')).toMatchObject({ ok: false, reason: 'empty_name' })
    expect(validateIdentity('Ada', 'ada.example.com')).toMatchObject({ ok: false, reason: 'bad_email' })
    expect(validateIdentity('Ada', 'a@b@c')).toMatchObject({ ok: false, reason: 'bad_email' })
    expect(validateIdentity('  Ada  ', ' ada@example.com ')).toEqual({ ok: true, name: 'Ada', email: 'ada@example.com' })
  })
})
