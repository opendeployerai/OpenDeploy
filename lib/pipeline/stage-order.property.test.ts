// Feature: local-projects-and-version-control, Property 20: Pipeline stage order is valid
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { isValidBranchName } from '@/lib/git/refs'
import { checkStageRules, isReservedEnvBranch, MIN_STAGES, type NewStage } from './pipelines'

/**
 * **Validates: Requirements 13.1, 13.2, 13.3, 13.4**
 *
 * For all proposed stage lists, the stage rules accept if and only if the list
 * has at least two stages, every Environment and every Environment_Branch
 * appears at most once, no Environment_Branch begins with `feature/` or
 * `promotion/` (ASCII case-insensitive), every branch is a valid Git branch
 * name, and the last stage's branch is the Main_Branch. A rejection names the
 * first rule broken, in the documented order.
 */

const RUNS = { numRuns: 200 }

/** Flip the case of each ASCII letter at random. */
const caseMix = (s: string): fc.Arbitrary<string> =>
  fc
    .array(fc.boolean(), { minLength: s.length, maxLength: s.length })
    .map((flips) => [...s].map((c, i) => (flips[i] ? c.toUpperCase() : c.toLowerCase())).join(''))

const plainBranchArb = fc.constantFrom('main', 'master', 'uat', 'qa', 'dev', 'release', 'featurex', 'feature', 'promo/x', 'env/sit')
const reservedBranchArb = fc
  .tuple(fc.constantFrom('feature/', 'promotion/'), fc.constantFrom('US-0001', 'P-0002', 'x', 'main'))
  .chain(([prefix, rest]) => caseMix(prefix).map((p) => p + rest))
const invalidBranchArb = fc.constantFrom('bad..name', 'has space', '-lead', 'end.lock', 'a~b')

const branchArb = fc.oneof(
  { weight: 8, arbitrary: plainBranchArb },
  { weight: 2, arbitrary: reservedBranchArb },
  { weight: 1, arbitrary: invalidBranchArb },
)

const stageArb: fc.Arbitrary<NewStage> = fc.record({
  environmentId: fc.constantFrom('env-1', 'env-2', 'env-3', 'env-4', 'env-5'),
  envBranch: branchArb,
})

const mainArb = fc.constantFrom('main', 'master', 'release')

/** An independent model of the rule order. */
function expectedFailure(stages: NewStage[], main: string): { reason: string; stageIndex?: number } | null {
  if (stages.length < MIN_STAGES) return { reason: 'too_few_stages' }
  const firstDup = (key: (s: NewStage) => string): number =>
    stages.findIndex((s, i) => stages.slice(0, i).some((t) => key(t) === key(s)))
  const envDup = firstDup((s) => s.environmentId)
  if (envDup >= 0) return { reason: 'duplicate_environment', stageIndex: envDup }
  const branchDup = firstDup((s) => s.envBranch)
  if (branchDup >= 0) return { reason: 'duplicate_branch', stageIndex: branchDup }
  const reserved = stages.findIndex((s) => /^(feature|promotion)\//i.test(s.envBranch))
  if (reserved >= 0) return { reason: 'reserved_prefix', stageIndex: reserved }
  const invalid = stages.findIndex((s) => !isValidBranchName(s.envBranch).ok)
  if (invalid >= 0) return { reason: 'invalid_branch', stageIndex: invalid }
  if (stages[stages.length - 1].envBranch !== main) {
    return { reason: 'last_stage_not_main', stageIndex: stages.length - 1 }
  }
  return null
}

describe('Property 20: Pipeline stage order is valid', () => {
  it('accepts exactly the valid lists and names the first broken rule', () => {
    fc.assert(
      fc.property(fc.array(stageArb, { maxLength: 6 }), mainArb, (stages, main) => {
        const result = checkStageRules(stages, main)
        const expected = expectedFailure(stages, main)
        if (expected === null) {
          expect(result).toBeNull()
        } else {
          expect(result).not.toBeNull()
          expect(result!.ok).toBe(false)
          expect(result!.reason).toBe(expected.reason)
          expect((result as { stageIndex?: number }).stageIndex).toBe(expected.stageIndex)
        }
      }),
      RUNS,
    )
  })

  it('accepts every well-formed list: unique environments and branches, last stage on main', () => {
    const validArb = fc
      .tuple(
        fc.uniqueArray(fc.constantFrom('dev', 'qa', 'uat', 'sit', 'staging', 'env/a', 'featurex'), {
          minLength: MIN_STAGES - 1,
          maxLength: 6,
        }),
        mainArb,
      )
      .map(([branches, main]) => {
        const all = [...branches.filter((b) => (b as string) !== main), main as string]
        return { main, stages: all.map((envBranch, i) => ({ environmentId: `env-${i}`, envBranch })) }
      })
      .filter(({ stages }) => stages.length >= MIN_STAGES)
    fc.assert(
      fc.property(validArb, ({ stages, main }) => {
        expect(checkStageRules(stages, main)).toBeNull()
      }),
      RUNS,
    )
  })

  it('rejects any list whose last stage is not on the main branch, once the other rules hold', () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.constantFrom('dev', 'qa', 'uat', 'sit', 'staging'), { minLength: MIN_STAGES, maxLength: 5 }),
        (branches) => {
          const stages = branches.map((envBranch, i) => ({ environmentId: `env-${i}`, envBranch }))
          const result = checkStageRules(stages, 'main')
          expect(result?.reason).toBe('last_stage_not_main')
          expect((result as { stageIndex?: number } | null)?.stageIndex).toBe(stages.length - 1)
        },
      ),
      RUNS,
    )
  })

  it('treats the reserved prefixes as reserved in any ASCII case, and nothing else', () => {
    fc.assert(
      fc.property(reservedBranchArb, (name) => {
        expect(isReservedEnvBranch(name)).toBe(true)
      }),
      RUNS,
    )
    fc.assert(
      fc.property(fc.oneof(plainBranchArb, fc.stringMatching(/^[a-z0-9][a-z0-9-]{0,10}$/)), (name) => {
        expect(isReservedEnvBranch(name)).toBe(/^(feature|promotion)\//i.test(name))
      }),
      RUNS,
    )
  })
})
