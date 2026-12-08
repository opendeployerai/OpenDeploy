/**
 * Property 21: Feature and promotion branch names are derived correctly.
 *
 * **Validates: Requirements 14.2, 19.3**
 */
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  featureBranchName,
  hasReservedPrefix,
  isValidBranchName,
  promotionBranchName,
} from '../git/refs'
import { MemoryStorage } from '../storage/memory'

const RUNS = { numRuns: 100 }

/** `US-%04d` ids, including numbers past 9999 where the padding stops. */
const storyIdArb = fc.integer({ min: 1, max: 99_999 }).map((n) => `US-${String(n).padStart(4, '0')}`)

/** `P%04d` ids, as storage allocates them. */
const promotionIdArb = fc.integer({ min: 1, max: 99_999 }).map((n) => `P${String(n).padStart(4, '0')}`)

/**
 * Environment_Branch names: one or more `/`-separated parts drawn from
 * characters Git allows (plus `.`, `@`, `-` to exercise the edge rules), kept
 * only when they are valid branch names without a reserved prefix, which is
 * what pipeline setup accepts (R13.4).
 */
const partArb = fc
  .array(fc.constantFrom(...'abcxyzABZ019_-.@'.split('')), { minLength: 1, maxLength: 8 })
  .map((chars) => chars.join(''))
const envBranchArb = fc
  .array(partArb, { minLength: 1, maxLength: 3 })
  .map((parts) => parts.join('/'))
  .filter((name) => isValidBranchName(name).ok && !hasReservedPrefix(name))

describe('Property 21: derived branch names', () => {
  it('featureBranchName(id) is feature/<id>, a valid, reserved, non-flaglike branch', () => {
    fc.assert(
      fc.property(storyIdArb, (id) => {
        const name = featureBranchName(id)
        expect(name).toBe(`feature/${id}`)
        expect(isValidBranchName(name)).toEqual({ ok: true })
        expect(hasReservedPrefix(name)).toBe(true)
        expect(name.startsWith('-')).toBe(false)
      }),
      RUNS,
    )
  })

  it('promotionBranchName(pid, env) is promotion/<pid>-<env>, valid and reserved', () => {
    fc.assert(
      fc.property(promotionIdArb, envBranchArb, (pid, env) => {
        const name = promotionBranchName(pid, env)
        expect(name).toBe(`promotion/${pid}-${env}`)
        expect(isValidBranchName(name)).toEqual({ ok: true })
        expect(hasReservedPrefix(name)).toBe(true)
        expect(name.startsWith('-')).toBe(false)
        // A derived name never equals an Environment_Branch name, which cannot be reserved.
        expect(name).not.toBe(env)
      }),
      RUNS,
    )
  })

  it("storage's promotion branch equals promotionBranchName for every valid destination branch", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(envBranchArb, { minLength: 1, maxLength: 4 }), async (destBranches) => {
        const storage = new MemoryStorage()
        const project = await storage.projects.create({
          mode: 'cli',
          label: 'App',
          root: '/work/App',
          defaultPackageDir: 'force-app',
        })
        for (const destEnvBranch of destBranches) {
          const promotion = await storage.promotions.create({
            projectId: project.id,
            sourceStageId: 'stage-src',
            destStageId: 'stage-dest',
            storyIds: ['US-0001'],
            isBackPromotion: false,
            destEnvBranch,
          })
          expect(promotion.branch).toBe(promotionBranchName(promotion.id, destEnvBranch))
          expect(isValidBranchName(promotion.branch).ok).toBe(true)
          expect(hasReservedPrefix(promotion.branch)).toBe(true)
          // Finish it so the next create is not blocked by the one-active rule.
          await storage.promotions.setState(project.id, promotion.id, 'completed')
        }
      }),
      RUNS,
    )
  })
})
