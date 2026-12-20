// Feature: project-page-ux, Property 7: Inserting a stage
// **Validates: Requirements 4.6, 4.7**
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { isValidDrafts, validDraftsArb } from './canvas-edit.arbitraries'
import { addPositions, insertStage } from './canvas-edit'

const NEW_KEY = 'new-stage'

const caseArb = validDraftsArb().chain((drafts) =>
  fc.record({
    drafts: fc.constant(drafts),
    position: fc.constantFrom(...addPositions(drafts)),
  }),
)

describe('Feature: project-page-ux, Property 7: Inserting a stage', () => {
  it('adds one stage at the position and leaves every other destination unchanged', () => {
    fc.assert(
      fc.property(caseArb, ({ drafts, position }) => {
        const result = insertStage(drafts, position, { key: NEW_KEY, environmentId: 'env-new', envBranch: 'new-branch' })

        expect(result).toHaveLength(drafts.length + 1)
        expect(isValidDrafts(result)).toBe(true)

        const byKey = new Map(result.map((d) => [d.key, d]))
        const added = byKey.get(NEW_KEY)
        expect(added).toBeDefined()
        expect(added!.environmentId).toBe('env-new')
        expect(added!.envBranch).toBe('new-branch')

        if (position.kind === 'connector') {
          expect(added!.destinationKey).toBe(position.toKey)
          expect(byKey.get(position.fromKey)!.destinationKey).toBe(NEW_KEY)
        } else {
          expect(added!.destinationKey).toBe(position.targetKey)
        }

        const changedKey = position.kind === 'connector' ? position.fromKey : null
        for (const d of drafts) {
          if (d.key === changedKey) continue
          expect(byKey.get(d.key)!.destinationKey).toBe(d.destinationKey)
        }
      }),
      { numRuns: 200 },
    )
  })
})
