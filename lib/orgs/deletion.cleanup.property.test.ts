import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { cleanupDiff, type ListedOrg } from './deletion'

/**
 * Property 18: Cleanup diff
 *
 * For all pairs of org lists before and after `org list --clean`, `cleanupDiff`
 * returns exactly the scratch org usernames present before and absent after,
 * compared case-insensitively, without duplicates, in the order and spelling
 * of `before`.
 *
 * **Validates: Requirements 7.9**
 */

const RUNS = { numRuns: 200 }

/** A small pool so before and after often share usernames. */
const BASE_USERNAMES = [
  'test-abc123@example.com',
  'test-def456@example.com',
  'dev@acme.org',
  'scratch.one@my.org',
  'ci-user@example.net',
  'qa+1@example.com',
]

/** One base username with a random upper/lower spelling of each letter. */
const usernameArb: fc.Arbitrary<string> = fc
  .tuple(fc.constantFrom(...BASE_USERNAMES), fc.array(fc.boolean(), { minLength: 32, maxLength: 32 }))
  .map(([name, flips]) =>
    [...name].map((ch, i) => (flips[i % flips.length] ? ch.toUpperCase() : ch.toLowerCase())).join(''),
  )

const orgArb: fc.Arbitrary<ListedOrg> = fc.record({ username: usernameArb, isScratch: fc.boolean() })
const orgListArb = fc.array(orgArb, { maxLength: 12 })

/** Independent oracle: index-based scan of `before`, keeping the first scratch spelling per key. */
function expectedDiff(before: readonly ListedOrg[], after: readonly ListedOrg[]): string[] {
  const lower = (s: string) => s.toLowerCase()
  const result: string[] = []
  before.forEach((org, i) => {
    if (!org.isScratch) return
    const key = lower(org.username)
    if (after.some((a) => lower(a.username) === key)) return
    const firstScratchIndex = before.findIndex((b) => b.isScratch && lower(b.username) === key)
    if (firstScratchIndex === i) result.push(org.username)
  })
  return result
}

describe('Property 18: Cleanup diff', () => {
  it('matches the oracle for arbitrary before and after lists', () => {
    fc.assert(
      fc.property(orgListArb, orgListArb, (before, after) => {
        expect(cleanupDiff(before, after)).toEqual(expectedDiff(before, after))
      }),
      RUNS,
    )
  })

  it('returns only scratch usernames from before, absent from after, each once', () => {
    fc.assert(
      fc.property(orgListArb, orgListArb, (before, after) => {
        const diff = cleanupDiff(before, after)
        const afterKeys = new Set(after.map((o) => o.username.toLowerCase()))
        const diffKeys = diff.map((u) => u.toLowerCase())

        // No duplicates, case-insensitively.
        expect(new Set(diffKeys).size).toBe(diff.length)
        for (const username of diff) {
          // Exact spelling of a scratch entry in before.
          expect(before.some((o) => o.isScratch && o.username === username)).toBe(true)
          // Absent from after, case-insensitively.
          expect(afterKeys.has(username.toLowerCase())).toBe(false)
        }
        // Completeness: every scratch key from before missing from after is reported.
        for (const org of before) {
          if (org.isScratch && !afterKeys.has(org.username.toLowerCase())) {
            expect(diffKeys).toContain(org.username.toLowerCase())
          }
        }
      }),
      RUNS,
    )
  })

  it('ignores non-scratch orgs entirely', () => {
    fc.assert(
      fc.property(orgListArb, orgListArb, (before, after) => {
        const nonScratchOnly = before.map((o) => ({ ...o, isScratch: false }))
        expect(cleanupDiff(nonScratchOnly, after)).toEqual([])
      }),
      RUNS,
    )
  })

  it('returns nothing when after keeps every username of before in any case', () => {
    fc.assert(
      fc.property(orgListArb, fc.boolean(), (before, upper) => {
        const after = before.map((o) => ({
          username: upper ? o.username.toUpperCase() : o.username.toLowerCase(),
          isScratch: o.isScratch,
        }))
        expect(cleanupDiff(before, after)).toEqual([])
      }),
      RUNS,
    )
  })
})
