// Feature: pipeline-project-ux-and-org-tracking, Property 4: Diagram layout
// **Validates: Requirements 1.3, 1.4**
import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { CARD, layoutPipeline } from './diagram'
import { distanceToProduction, validatePipelineGraph, type StageNode } from './graph'

/**
 * Valid tree pipelines: stage k (k ≥ 1) promotes into a stage with a smaller
 * index, so the graph is acyclic and every chain ends at stage 0, the single
 * production stage. Ids and positions are shuffled so index order does not
 * leak into ids or positions.
 */
const treePipeline: fc.Arbitrary<StageNode[]> = fc
  .integer({ min: 1, max: 12 })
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

const PATH = /^M (-?[\d.]+) (-?[\d.]+) H (-?[\d.]+) V (-?[\d.]+) H (-?[\d.]+)$/

describe('Property 4: Diagram layout', () => {
  it('places columns by distance to production, stacks without overlap, and routes connectors edge to edge', () => {
    fc.assert(
      fc.property(treePipeline, (stages) => {
        expect(validatePipelineGraph(stages)).toEqual([])
        const layout = layoutPipeline(stages)
        const distance = new Map(stages.map((s) => [s.id, distanceToProduction(stages, s.id)]))
        const maxDistance = Math.max(...distance.values())

        // One card per stage.
        expect(layout.cards.map((c) => c.stageId).sort()).toEqual(stages.map((s) => s.id).sort())
        const box = new Map(layout.cards.map((c) => [c.stageId, c]))

        // R1.3: column = maxDistance − distanceToProduction; production is the rightmost column.
        for (const s of stages) {
          const card = box.get(s.id)!
          expect(card.column).toBe(maxDistance - distance.get(s.id)!)
          expect(card.x).toBe(card.column * (CARD.width + CARD.colGap))
          expect(card.w).toBe(CARD.width)
          expect(card.h).toBe(CARD.height)
        }

        // Stages that share a destination are in the same column.
        const byDest = new Map<string, StageNode[]>()
        for (const s of stages) {
          if (s.destinationStageId === null) continue
          byDest.set(s.destinationStageId, [...(byDest.get(s.destinationStageId) ?? []), s])
        }
        for (const feeders of byDest.values()) {
          expect(new Set(feeders.map((s) => box.get(s.id)!.column)).size).toBe(1)
        }

        // R1.4: cards in one column are stacked by position and do not overlap.
        const columns = new Map<number, StageNode[]>()
        for (const s of stages) {
          const c = box.get(s.id)!.column
          columns.set(c, [...(columns.get(c) ?? []), s])
        }
        for (const members of columns.values()) {
          const ordered = [...members].sort((a, b) => a.position - b.position)
          for (let i = 1; i < ordered.length; i++) {
            const above = box.get(ordered[i - 1].id)!
            const below = box.get(ordered[i].id)!
            expect(below.y).toBeGreaterThanOrEqual(above.y + above.h)
          }
        }

        // Connectors: one per non-production stage, right-middle of source to
        // left-middle of destination, destination further right.
        const nonProduction = stages.filter((s) => s.destinationStageId !== null)
        expect(layout.connectors).toHaveLength(nonProduction.length)
        const midXByDest = new Map<string, number>()
        for (const conn of layout.connectors) {
          const source = stages.find((s) => s.id === conn.from)!
          expect(conn.to).toBe(source.destinationStageId)
          const src = box.get(conn.from)!
          const dst = box.get(conn.to)!
          expect(dst.column).toBeGreaterThan(src.column)

          const m = PATH.exec(conn.path)
          expect(m).not.toBeNull()
          const [sx, sy, midX, vy, dx] = m!.slice(1).map(Number)
          expect(sx).toBe(src.x + src.w)
          expect(sy).toBe(src.y + src.h / 2)
          expect(dx).toBe(dst.x)
          expect(vy).toBe(dst.y + dst.h / 2)
          expect(midX).toBeGreaterThan(sx)
          expect(midX).toBeLessThan(dx)

          // Connectors into the same destination share the vertical join.
          if (midXByDest.has(conn.to)) expect(midX).toBe(midXByDest.get(conn.to))
          else midXByDest.set(conn.to, midX)

          // Label sits 8px right of the source card, at its vertical middle.
          expect(conn.label).toEqual({ x: sx + 8, y: sy })
        }

        // Width and height contain every card; the topmost and leftmost cards touch the origin.
        for (const card of layout.cards) {
          expect(card.x).toBeGreaterThanOrEqual(0)
          expect(card.y).toBeGreaterThanOrEqual(0)
          expect(card.x + card.w).toBeLessThanOrEqual(layout.width)
          expect(card.y + card.h).toBeLessThanOrEqual(layout.height)
        }
        expect(Math.min(...layout.cards.map((c) => c.y))).toBe(0)
        expect(Math.max(...layout.cards.map((c) => c.x + c.w))).toBe(layout.width)
        expect(Math.max(...layout.cards.map((c) => c.y + c.h))).toBe(layout.height)
      }),
      { numRuns: 200 },
    )
  })
})
