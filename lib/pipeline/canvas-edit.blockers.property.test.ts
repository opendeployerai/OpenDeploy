// Feature: project-page-ux, Property 9: Edit blockers
// **Validates: Requirements 4.9, 5.5, 5.6**
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { isValidDrafts, validDraftsArb } from './canvas-edit.arbitraries'
import { addBlocker, addPositions, removeBlocker } from './canvas-edit'
import { MIN_STAGES } from './pipeline-setup-view'

/** A valid pipeline graph plus a random subset of its stage keys with an Active_Promotion. */
const scenarioArb = validDraftsArb({ minStages: 2, maxStages: 8 }).chain((drafts) =>
  fc.record({
    drafts: fc.constant(drafts),
    active: fc.subarray(drafts.map((d) => d.key)),
  }),
)

describe('Feature: project-page-ux, Property 9: Edit blockers', () => {
  it('removeBlocker is non-null exactly for production, a minimum-size pipeline, or an active promotion from the stage or a feeder', () => {
    fc.assert(
      fc.property(scenarioArb, ({ drafts, active }) => {
        expect(isValidDrafts(drafts)).toBe(true)
        const activeFromKeys = new Set(active)
        const ctx = { drafts, activeFromKeys }

        for (const stage of drafts) {
          const isProduction = stage.destinationKey === null
          const tooFew = drafts.length <= MIN_STAGES
          const feederActive = drafts.some((d) => d.destinationKey === stage.key && activeFromKeys.has(d.key))
          const expectBlocked = isProduction || tooFew || activeFromKeys.has(stage.key) || feederActive

          const blocker = removeBlocker(stage.key, ctx)
          expect(blocker !== null).toBe(expectBlocked)
          if (blocker) expect(blocker.reason.length).toBeGreaterThan(0)
        }
      }),
      { numRuns: 200 },
    )
  })

  it('addBlocker is non-null exactly on a connector whose source stage has an active promotion', () => {
    fc.assert(
      fc.property(scenarioArb, ({ drafts, active }) => {
        const activeFromKeys = new Set(active)
        const ctx = { drafts, activeFromKeys }

        for (const position of addPositions(drafts)) {
          const expectBlocked = position.kind === 'connector' && activeFromKeys.has(position.fromKey)
          const blocker = addBlocker(position, ctx)
          expect(blocker !== null).toBe(expectBlocked)
          if (blocker) expect(blocker.reason.length).toBeGreaterThan(0)
        }
      }),
      { numRuns: 200 },
    )
  })
})
