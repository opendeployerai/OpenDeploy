// Feature: project-page-ux, Property 8: Removing a stage
// **Validates: Requirements 5.3**
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { isValidDrafts, validDraftsArb } from './canvas-edit.arbitraries'
import { addPositions, insertStage, removeStage } from './canvas-edit'
import type { ResolvedDraft } from './pipeline-setup-view'

function destinations(drafts: readonly ResolvedDraft[]): Map<string, string | null> {
  return new Map(drafts.map((d) => [d.key, d.destinationKey]))
}

/** A valid graph (at least 3 stages, since removal is blocked at 2) and one of its non-production stages. */
const graphAndStageArb = validDraftsArb({ minStages: 3 }).chain((drafts) =>
  fc.record({
    drafts: fc.constant(drafts),
    key: fc.constantFrom(...drafts.filter((d) => d.destinationKey !== null).map((d) => d.key)),
  }),
)

/** A valid graph and one of its Add positions. */
const graphAndPositionArb = validDraftsArb().chain((drafts) =>
  fc.record({ drafts: fc.constant(drafts), position: fc.constantFrom(...addPositions(drafts)) }),
)

describe('Feature: project-page-ux, Property 8: Removing a stage', () => {
  it('removes the stage and reconnects its feeders to its destination', () => {
    fc.assert(
      fc.property(graphAndStageArb, ({ drafts, key }) => {
        const removed = drafts.find((d) => d.key === key)!
        const result = removeStage(drafts, key)

        expect(isValidDrafts(result)).toBe(true)
        expect(result).toHaveLength(drafts.length - 1)
        expect(result.some((d) => d.key === key)).toBe(false)

        const after = destinations(result)
        for (const d of drafts) {
          if (d.key === key) continue
          const expected = d.destinationKey === key ? removed.destinationKey : d.destinationKey
          expect(after.get(d.key)).toBe(expected)
        }
      }),
      { numRuns: 200 },
    )
  })

  it('inserting a stage and then removing it restores the original destinations', () => {
    fc.assert(
      fc.property(graphAndPositionArb, ({ drafts, position }) => {
        const stage = { key: 'new-stage', environmentId: 'env-new', envBranch: 'branch-new' }
        const inserted = insertStage(drafts, position, stage)
        expect(inserted).toHaveLength(drafts.length + 1)

        const restored = removeStage(inserted, stage.key)
        expect(isValidDrafts(restored)).toBe(true)
        expect(destinations(restored)).toEqual(destinations(drafts))
      }),
      { numRuns: 200 },
    )
  })
})
