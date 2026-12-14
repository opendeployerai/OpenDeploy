// Feature: pipeline-project-ux-and-org-tracking, Property 5: Ahead and behind counts
// **Validates: Requirements 1.5**
import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { stageCounts } from './diagram'
import type { StageNode } from './graph'

/**
 * Valid tree pipelines: stage k (k ≥ 1) promotes into a stage with a smaller
 * index, so every chain ends at stage 0, the single production stage. Ids and
 * positions are shuffled so index order does not leak into either.
 */
const treePipeline: fc.Arbitrary<StageNode[]> = fc
  .integer({ min: 1, max: 8 })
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

/** A small story pool so stories overlap across stages. */
const STORIES = ['US-1', 'US-2', 'US-3', 'US-4', 'US-5', 'US-6']

/**
 * A pipeline plus a presence map. Each stage either has no entry (meaning no
 * stories) or an entry with any subset of the pool, possibly empty.
 */
const pipelineWithPresence = treePipeline.chain((stages) =>
  fc
    .tuple(
      ...stages.map(() => fc.option(fc.subarray(STORIES), { nil: undefined })),
    )
    .map((subsets) => {
      const presence = new Map<string, ReadonlySet<string>>()
      stages.forEach((s, i) => {
        if (subsets[i] !== undefined) presence.set(s.id, new Set(subsets[i]))
      })
      return { stages, presence }
    }),
)

/** Reference: stages reached by following destinations from `id`, excluding `id`. */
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

function presentIn(presence: Map<string, ReadonlySet<string>>, id: string): string[] {
  return [...(presence.get(id) ?? [])]
}

describe('Property 5: Ahead and behind counts', () => {
  it('matches a reference set implementation for every non-production stage', () => {
    fc.assert(
      fc.property(pipelineWithPresence, ({ stages, presence }) => {
        const counts = stageCounts(stages, presence)

        // One entry per non-production stage, keyed by the source stage.
        const nonProduction = stages.filter((s) => s.destinationStageId !== null).map((s) => s.id)
        expect([...counts.keys()].sort()).toEqual([...nonProduction].sort())

        for (const s of stages) {
          const d = s.destinationStageId
          if (d === null) continue
          const here = new Set(presentIn(presence, s.id))
          const there = new Set(presentIn(presence, d))

          // ahead(s) = present(s) − present(d)
          const ahead = [...here].filter((x) => !there.has(x)).sort()

          // behind(s) = (present(d) ∪ ⋃ present(h) for h ∈ higherStages(d)) − present(s)
          const above = new Set(there)
          for (const h of chain(stages, d)) for (const x of presentIn(presence, h)) above.add(x)
          const behind = [...above].filter((x) => !here.has(x)).sort()

          expect(counts.get(s.id)).toEqual({ ahead, behind })
        }
      }),
      { numRuns: 200 },
    )
  })
})
