// Feature: project-page-ux, Property 5: Offered environments
// **Validates: Requirements 4.4**
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { isValidDrafts, validDraftsArb } from './canvas-edit.arbitraries'
import { availableEnvironments } from './canvas-edit'

type Env = { id: string; label: string }

/**
 * Environments whose ids overlap the ids used by `validDraftsArb` (`env0`..`env7`)
 * and also include ids no stage uses, in a random order.
 */
const environmentsArb: fc.Arbitrary<Env[]> = fc
  .uniqueArray(
    fc.oneof(
      fc.integer({ min: 0, max: 9 }).map((i) => `env${i}`),
      fc.string({ minLength: 1, maxLength: 8 }).map((s) => `other-${s}`),
    ),
    { maxLength: 14 },
  )
  .map((ids) => ids.map((id, i) => ({ id, label: `Env ${i}` })))

describe('Feature: project-page-ux, Property 5: Offered environments', () => {
  it('returns exactly the environments no stage uses, in their original order', () => {
    fc.assert(
      fc.property(environmentsArb, validDraftsArb(), (environments, drafts) => {
        expect(isValidDrafts(drafts)).toBe(true)

        const result = availableEnvironments(environments, drafts)
        const used = new Set(drafts.map((d) => d.environmentId))

        // Same objects, same order, as filtering the input by "not used".
        expect(result).toEqual(environments.filter((e) => !used.has(e.id)))
        for (const env of result) expect(environments).toContain(env)

        // Every input environment is either offered or used by a stage, never both.
        for (const env of environments) {
          expect(result.includes(env)).toBe(!used.has(env.id))
        }
      }),
      { numRuns: 200 },
    )
  })
})
