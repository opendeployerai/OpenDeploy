// Feature: project-page-ux, Property 4: Add positions
// **Validates: Requirements 4.1**
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { isValidDrafts, validDraftsArb } from './canvas-edit.arbitraries'
import { addPositions, type AddPosition } from './canvas-edit'

function positionId(p: AddPosition): string {
  return p.kind === 'connector' ? `connector:${p.fromKey}->${p.toKey}` : `before:${p.targetKey}`
}

describe('Feature: project-page-ux, Property 4: Add positions', () => {
  it('returns one connector per stage with a destination and one before per stage nothing promotes into', () => {
    fc.assert(
      fc.property(validDraftsArb(), (drafts) => {
        expect(isValidDrafts(drafts)).toBe(true)

        const positions = addPositions(drafts)
        const ids = positions.map(positionId)

        // No duplicates.
        expect(new Set(ids).size).toBe(ids.length)

        // Expected set computed directly from the drafts.
        const targets = new Set(drafts.flatMap((d) => (d.destinationKey === null ? [] : [d.destinationKey])))
        const expected = new Set<string>()
        for (const d of drafts) {
          if (d.destinationKey !== null) expected.add(`connector:${d.key}->${d.destinationKey}`)
          if (!targets.has(d.key)) expected.add(`before:${d.key}`)
        }
        expect(new Set(ids)).toEqual(expected)

        const connectors = positions.filter((p) => p.kind === 'connector')
        const befores = positions.filter((p) => p.kind === 'before')
        expect(connectors).toHaveLength(drafts.length - 1)
        expect(befores).toHaveLength(drafts.filter((d) => !targets.has(d.key)).length)
      }),
      { numRuns: 200 },
    )
  })
})
