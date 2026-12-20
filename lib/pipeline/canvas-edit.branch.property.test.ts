// Feature: project-page-ux, Property 6: Proposed branch
// **Validates: Requirements 4.5**
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { hasReservedPrefix, isValidBranchName } from '@/lib/git/refs'
import { proposeBranch } from './canvas-edit'

/** Characters that stress the sanitizer: separators, git-forbidden chars, dots, and a few non-ASCII letters. */
const trickyChar = fc.constantFrom(
  '-', '.', '/', ' ', '~', '^', ':', '?', '*', '[', '\\', '@', '{', '_',
  'a', 'Z', '0', '9', 'é', 'İ', 'ß', '中', '\u0000', '\u007f', '\t',
)

const labelArb = fc.oneof(
  fc.string({ unit: 'binary', maxLength: 30 }),
  fc.string({ unit: trickyChar, maxLength: 30 }),
  fc.constantFrom('', 'HEAD', '@', 'feature/x', 'promotion/y', 'qa.lock', '..', '-dev-', 'Dev QA', 'env', 'ENV-2'),
  fc.tuple(fc.constantFrom('feature/', 'promotion/', '.', '-', 'x.lock'), fc.string({ maxLength: 10 })).map(([a, b]) => a + b),
)

/** Taken names that likely collide: the uncontended proposal and its -2, -3, … suffixes, plus random names. */
const caseArb = labelArb.chain((label) => {
  const base = proposeBranch(label, [])
  const collisions = [base, ...Array.from({ length: 6 }, (_, i) => `${base}-${i + 2}`), 'env', 'env-2', 'env-3']
  return fc.record({
    label: fc.constant(label),
    taken: fc.tuple(fc.subarray(collisions), fc.array(fc.string({ maxLength: 12 }), { maxLength: 5 })).map(([a, b]) => [...a, ...b]),
  })
})

describe('Feature: project-page-ux, Property 6: Proposed branch', () => {
  it('proposes a valid, unreserved branch name that is not taken', () => {
    fc.assert(
      fc.property(caseArb, ({ label, taken }) => {
        const name = proposeBranch(label, taken)
        expect(isValidBranchName(name)).toEqual({ ok: true })
        expect(hasReservedPrefix(name)).toBe(false)
        expect(taken).not.toContain(name)
      }),
      { numRuns: 500 },
    )
  })
})
