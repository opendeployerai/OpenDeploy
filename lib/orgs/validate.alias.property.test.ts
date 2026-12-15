import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { validateOrgAlias, type OrgAliasRule } from './validate'

// Feature: org-lifecycle-management, Property 1: Org_Alias validation
// **Validates: Requirements 1.5**

const ALIAS_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/

const startChar = fc.constantFrom(...'abcxyzABCXYZ0189'.split(''))
const bodyChar = fc.constantFrom(...'aZ09_.-'.split(''))
const badChar = fc.constantFrom(' ', '@', '/', '\\', '"', "'", ';', '$', '\t', '\n', 'é', '日', '😀', '+', '=')

/** Valid aliases of length 1 to 80. */
const validAlias = fc
  .tuple(startChar, fc.array(bodyChar, { maxLength: 79 }))
  .map(([first, rest]) => first + rest.join(''))

/** Strings near the rule boundaries: bad first characters, bad characters, too long. */
const nearAlias = fc.oneof(
  fc.constant(''),
  fc.tuple(fc.constantFrom('_', '.', '-', ' '), fc.array(bodyChar, { maxLength: 85 })).map(([f, r]) => f + r.join('')),
  fc
    .tuple(validAlias, badChar, fc.nat())
    .map(([a, bad, i]) => {
      const at = i % (a.length + 1)
      return a.slice(0, at) + bad + a.slice(at)
    }),
  fc.tuple(startChar, fc.array(bodyChar, { minLength: 78, maxLength: 90 })).map(([f, r]) => f + r.join('')),
  fc.string({ maxLength: 90 }),
)

const anyAlias = fc.oneof(validAlias, nearAlias)

/** Existing aliases, sometimes including the candidate itself. */
const scenario = fc
  .tuple(anyAlias, fc.array(fc.oneof(validAlias, fc.string({ maxLength: 20 })), { maxLength: 6 }), fc.boolean())
  .map(([alias, others, includeSelf]) => ({
    alias,
    existing: includeSelf ? [...others, alias] : others.filter((o) => o !== alias),
  }))

function ruleIsBroken(rule: OrgAliasRule, alias: string, existing: readonly string[]): boolean {
  switch (rule) {
    case 'empty':
      return alias.length === 0
    case 'too_long':
      return alias.length > 80
    case 'start':
      return !/^[A-Za-z0-9]/.test(alias)
    case 'characters':
      return !/^[A-Za-z0-9_.-]*$/.test(alias)
    case 'duplicate':
      return existing.includes(alias)
  }
}

describe('Property 1: Org_Alias validation', () => {
  it('accepts exactly the aliases that match the pattern and are not taken, and names a broken rule otherwise', () => {
    fc.assert(
      fc.property(scenario, ({ alias, existing }) => {
        const result = validateOrgAlias(alias, existing)
        const shouldAccept = ALIAS_PATTERN.test(alias) && !existing.includes(alias)

        expect(result.ok).toBe(shouldAccept)
        if (result.ok) {
          expect(result.value).toBe(alias)
        } else {
          expect(ruleIsBroken(result.rule, alias, existing)).toBe(true)
          expect(result.message.length).toBeGreaterThan(0)
        }
      }),
      { numRuns: 300 },
    )
  })

  it('compares existing aliases case-sensitively', () => {
    fc.assert(
      fc.property(
        validAlias.filter((a) => a.toUpperCase() !== a),
        (alias) => {
          expect(validateOrgAlias(alias, [alias.toUpperCase()]).ok).toBe(true)
          const dup = validateOrgAlias(alias, [alias])
          expect(dup.ok).toBe(false)
          if (!dup.ok) expect(dup.rule).toBe('duplicate')
        },
      ),
      { numRuns: 100 },
    )
  })
})
