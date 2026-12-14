// Feature: pipeline-project-ux-and-org-tracking, Property 3: Reachability relations
// **Validates: Requirements 2.7, 2.8**
import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { distanceToProduction, higherStages, lowerStages, type StageNode } from './graph'

/**
 * Valid tree pipelines: stage k (k ≥ 1) promotes into a stage with a smaller
 * index, so the graph is acyclic and every chain ends at stage 0, the single
 * production stage. Ids and positions are shuffled so that index order does
 * not leak into ids or positions.
 */
const treePipeline: fc.Arbitrary<StageNode[]> = fc
  .integer({ min: 1, max: 10 })
  .chain((n) =>
    fc.tuple(
      fc.tuple(...Array.from({ length: n }, (_, k) => fc.integer({ min: 0, max: Math.max(0, k - 1) }))),
      fc.uniqueArray(fc.string({ minLength: 1, maxLength: 6 }), { minLength: n, maxLength: n }),
      fc.shuffledSubarray(
        Array.from({ length: n }, (_, i) => i),
        { minLength: n, maxLength: n },
      ),
    ),
  )
  .map(([parents, ids, positions]) =>
    parents.map((parent, k): StageNode => ({
      id: ids[k],
      position: positions[k],
      destinationStageId: k === 0 ? null : ids[parent],
      stageType: k === 0 ? 'production' : 'test',
    })),
  )

/** Reference: the destination chain from `id`, excluding `id` itself, in order. */
function chain(stages: StageNode[], id: string): string[] {
  const dest = new Map(stages.map((s) => [s.id, s.destinationStageId]))
  const out: string[] = []
  let next = dest.get(id) ?? null
  while (next !== null) {
    out.push(next)
    next = dest.get(next) ?? null
  }
  return out
}

describe('Property 3: Reachability relations', () => {
  it('higherStages is the destination chain, mirrors lowerStages, and matches distanceToProduction', () => {
    fc.assert(
      fc.property(treePipeline, (stages) => {
        const production = stages.find((s) => s.destinationStageId === null)!
        for (const s of stages) {
          const expected = chain(stages, s.id)
          const higher = higherStages(stages, s.id)

          // Exactly the stages reached by following destinations one or more times.
          expect([...higher].sort()).toEqual([...expected].sort())
          expect(higher.has(s.id)).toBe(false)

          // The promotion destination is the first stage on the chain.
          if (s.destinationStageId !== null) expect(expected[0]).toBe(s.destinationStageId)

          // Every non-production chain ends at production.
          if (s.id !== production.id) expect(expected[expected.length - 1]).toBe(production.id)

          expect(distanceToProduction(stages, s.id)).toBe(expected.length)

          // t ∈ higherStages(s) ⇔ s ∈ lowerStages(t).
          for (const t of stages) {
            expect(higher.has(t.id)).toBe(lowerStages(stages, t.id).has(s.id))
          }
        }

        // The production stage has no Higher_Stage.
        expect(higherStages(stages, production.id).size).toBe(0)
        expect(distanceToProduction(stages, production.id)).toBe(0)
      }),
      { numRuns: 200 },
    )
  })
})
