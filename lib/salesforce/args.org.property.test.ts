import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { UnknownOrgError, assertKnownOrg, type KnownOrg } from './args'

// Feature: salesforce-cli-integration, Property 5
// Org arguments are limited to authorized orgs.
// **Validates: Requirements 4.2**

/**
 * Usernames and aliases come from a small alphabet (mixed case, `@`, `.`, `-`)
 * so that generated candidate strings often collide with, or differ only in
 * case from, a real org value. Org values are never empty.
 */
const orgValue = fc.stringMatching(/^[aAbB@.-]{1,4}$/)

const knownOrg: fc.Arbitrary<KnownOrg> = fc.record(
  {
    username: orgValue,
    alias: fc.option(orgValue, { nil: null }),
  },
  { requiredKeys: ['username'] },
)

const orgList = fc.array(knownOrg, { maxLength: 6 })

/** Flips the case of every letter, so the result differs only in case. */
const swapCase = (s: string) =>
  s.replace(/[a-z]/gi, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()))

/** The oracle: s equals the username or alias of some org. */
const isAuthorized = (s: string, orgs: readonly KnownOrg[]) =>
  orgs.some((o) => o.username === s || (o.alias != null && o.alias === s))

/**
 * Candidates are drawn from the orgs' own values, case-swapped versions of
 * them, the empty string, and arbitrary strings in the same alphabet.
 */
const scenario = orgList.chain((orgs) => {
  const values = orgs.flatMap((o) => (o.alias != null ? [o.username, o.alias] : [o.username]))
  const candidates: fc.Arbitrary<string>[] = [
    fc.constant(''),
    fc.stringMatching(/^[aAbB@.-]{0,4}$/),
    fc.string(),
  ]
  if (values.length > 0) {
    candidates.push(fc.constantFrom(...values))
    candidates.push(fc.constantFrom(...values).map(swapCase))
  }
  return fc.tuple(fc.oneof(...candidates), fc.constant(orgs))
})

describe('Property 5: org arguments are limited to authorized orgs', () => {
  it('assertKnownOrg succeeds iff s is the username or alias of an org', () => {
    fc.assert(
      fc.property(scenario, ([s, orgs]) => {
        if (isAuthorized(s, orgs)) {
          expect(assertKnownOrg(s, orgs)).toBe(s)
        } else {
          expect(() => assertKnownOrg(s, orgs)).toThrow(UnknownOrgError)
        }
      }),
      { numRuns: 200 },
    )
  })
})
