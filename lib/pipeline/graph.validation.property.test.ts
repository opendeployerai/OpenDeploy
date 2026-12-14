// Feature: pipeline-project-ux-and-org-tracking, Property 1: Pipeline graph validation
// **Validates: Requirements 2.3, 2.4, 2.5**
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { validatePipelineGraph, type StageNode, type StageType } from './graph'

const stageType = fc.constantFrom<StageType>('build', 'test', 'production')

// Random graphs: each destination is null, any stage (self loops and longer
// loops included), or an id that is not in the pipeline.
const randomGraph = fc
  .integer({ min: 0, max: 8 })
  .chain((n) =>
    fc.array(
      fc.record({
        dest: fc.oneof(
          fc.constant<null>(null),
          fc.integer({ min: 0, max: Math.max(0, n - 1) }).map((i) => `s${i}`),
          fc.constantFrom('missing', 'gone'),
        ),
        type: stageType,
        position: fc.integer({ min: 0, max: 10 }),
      }),
      { minLength: n, maxLength: n },
    ),
  )
  .map((rows): StageNode[] =>
    rows.map((r, i) => ({ id: `s${i}`, position: r.position, destinationStageId: r.dest, stageType: r.type })),
  )

// Valid trees (stage i promotes into a stage with a smaller index), with a
// chance of random stage types and one random destination edit, so the
// "no issues" side and near misses are both covered.
const treeGraph = fc
  .integer({ min: 1, max: 8 })
  .chain((n) =>
    fc.record({
      parents: fc.array(fc.nat(), { minLength: n, maxLength: n }),
      positions: fc.array(fc.integer({ min: 0, max: 10 }), { minLength: n, maxLength: n }),
      types: fc.option(fc.array(stageType, { minLength: n, maxLength: n }), { nil: undefined }),
      edit: fc.option(
        fc.record({
          stage: fc.nat({ max: n - 1 }),
          dest: fc.oneof(fc.constant<null>(null), fc.nat({ max: n - 1 }).map((i) => `s${i}`), fc.constant('missing')),
        }),
        { nil: undefined },
      ),
    }),
  )
  .map(({ parents, positions, types, edit }): StageNode[] => {
    const stages: StageNode[] = parents.map((p, i) => ({
      id: `s${i}`,
      position: positions[i],
      destinationStageId: i === 0 ? null : `s${p % i}`,
      stageType: types ? types[i] : i === 0 ? 'production' : 'test',
    }))
    if (edit) stages[edit.stage] = { ...stages[edit.stage], destinationStageId: edit.dest }
    return stages
  })

// Independent oracle for the rules in R2.3, R2.4, R2.5.
function oracle(stages: StageNode[]) {
  const byId = new Map(stages.map((s) => [s.id, s]))
  const sinks = stages.filter((s) => s.destinationStageId === null)
  const unknown = stages.filter((s) => s.destinationStageId !== null && !byId.has(s.destinationStageId))
  let hasLoop = false
  let allReachSink = sinks.length === 1
  for (const start of stages) {
    const seen = new Set<string>()
    let current: StageNode | undefined = start
    while (current && current.destinationStageId !== null && !seen.has(current.id)) {
      seen.add(current.id)
      current = byId.get(current.destinationStageId)
    }
    if (current && seen.has(current.id)) hasLoop = true
    if (!current || current !== sinks[0]) allReachSink = false
  }
  const badType = stages.filter((s) => (s.destinationStageId === null) !== (s.stageType === 'production'))
  const valid = allReachSink && unknown.length === 0 && badType.length === 0
  return { sinkCount: sinks.length, unknown, hasLoop, badType, valid }
}

describe('Property 1: Pipeline graph validation', () => {
  it('returns no issues exactly for valid graphs, and reports each broken rule', () => {
    fc.assert(
      fc.property(fc.oneof(randomGraph, treeGraph), (stages) => {
        const issues = validatePipelineGraph(stages)
        const expected = oracle(stages)

        expect(issues.length === 0).toBe(expected.valid)

        // R2.3: production count issue iff not exactly one stage without a destination.
        const countIssues = issues.filter((i) => i.kind === 'production_count')
        if (expected.sinkCount !== 1) {
          expect(countIssues).toEqual([{ kind: 'production_count', count: expected.sinkCount }])
        } else {
          expect(countIssues).toEqual([])
        }

        // Unknown destinations, one per offending stage.
        const unknownIds = issues.flatMap((i) => (i.kind === 'unknown_destination' ? [i.stageId] : []))
        expect(new Set(unknownIds)).toEqual(new Set(expected.unknown.map((s) => s.id)))
        expect(unknownIds.length).toBe(expected.unknown.length)

        // R2.4: a loop issue iff some destination chain repeats a stage; each
        // reported loop is a real cycle in destination order.
        const loops = issues.flatMap((i) => (i.kind === 'loop' ? [i.stageIds] : []))
        expect(loops.length > 0).toBe(expected.hasLoop)
        const byId = new Map(stages.map((s) => [s.id, s]))
        for (const loop of loops) {
          expect(loop.length).toBeGreaterThan(0)
          expect(new Set(loop).size).toBe(loop.length)
          loop.forEach((id, k) => {
            expect(byId.get(id)?.destinationStageId).toBe(loop[(k + 1) % loop.length])
          })
        }

        // R2.5: production type on the stage without a destination, and only there.
        const typeIds = issues.flatMap((i) => (i.kind === 'production_type' ? [i.stageId] : []))
        expect(new Set(typeIds)).toEqual(new Set(expected.badType.map((s) => s.id)))
        expect(typeIds.length).toBe(expected.badType.length)
      }),
      { numRuns: 300 },
    )
  })
})
