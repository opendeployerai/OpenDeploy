// Feature: pipeline-project-ux-and-org-tracking, Property 2: Linear pipelines convert unchanged
import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { fromLinear, higherStages, lowerStages, validatePipelineGraph } from './graph'

// A linear pipeline of 1 to 10 stages with unique ids and unique positions,
// given to fromLinear in arbitrary order.
const linearPipeline = fc
  .uniqueArray(fc.integer({ min: -1000, max: 1000 }), { minLength: 1, maxLength: 10 })
  .chain((positions) =>
    fc
      .uniqueArray(fc.string({ minLength: 1, maxLength: 8 }), {
        minLength: positions.length,
        maxLength: positions.length,
      })
      .map((ids) => ids.map((id, i) => ({ id, position: positions[i] })))
      .chain((stages) => fc.shuffledSubarray(stages, { minLength: stages.length, maxLength: stages.length })),
  )

describe('Property 2: Linear pipelines convert unchanged', () => {
  /** **Validates: Requirements 2.6, 2.8** */
  it('fromLinear yields a valid graph whose higher/lower stages match position order', () => {
    fc.assert(
      fc.property(linearPipeline, (input) => {
        const graph = fromLinear(input)

        expect(graph).toHaveLength(input.length)
        expect(validatePipelineGraph(graph)).toEqual([])

        for (const stage of input) {
          const higher = new Set(input.filter((s) => s.position > stage.position).map((s) => s.id))
          const lower = new Set(input.filter((s) => s.position < stage.position).map((s) => s.id))
          expect(higherStages(graph, stage.id)).toEqual(higher)
          expect(lowerStages(graph, stage.id)).toEqual(lower)
        }
      }),
      { numRuns: 200 },
    )
  })
})
