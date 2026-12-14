// Pipeline_Diagram layout and counts (design "Diagram layout and counts",
// R1.3, R1.4, R1.5, R1.9).
//
// Pure functions: the diagram component, the setup preview, and the property
// tests share them. Coordinates are in pixels with the origin at the top left
// of the diagram.

import { distanceToProduction, higherStages } from './graph'
import type { StageNode } from './graph'
import type { PipelineRunStatus } from './types'

export const CARD = { width: 200, height: 72, colGap: 96, rowGap: 16 } as const

export type CardBox = { stageId: string; column: number; row: number; x: number; y: number; w: number; h: number }

/** `path` is an SVG `d` attribute; `label` is where the ahead/behind pill is anchored (its left middle). */
export type Connector = { from: string; to: string; path: string; label: { x: number; y: number } }

export type PipelineLayout = { width: number; height: number; cards: CardBox[]; connectors: Connector[] }

/** Horizontal gap between the source card's right edge and the label anchor. */
const LABEL_OFFSET = 8

function byPosition(a: StageNode, b: StageNode): number {
  if (a.position !== b.position) return a.position - b.position
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

/**
 * Lays out a valid pipeline tree. Each stage goes in column
 * `maxDistance − distanceToProduction(stage)`, so the Production_Stage is the
 * rightmost column (R1.3). Stages in one column are stacked by `position` with
 * `CARD.rowGap` between them (R1.4). Each column after the first is centered
 * vertically on the cards that feed it; a column fed by nothing is centered on
 * the cards placed before it.
 *
 * Every connector leaves the right middle of its source card, bends at the
 * middle of the column gap, and enters the left middle of its destination
 * card. Connectors into the same destination therefore share the vertical
 * segment next to it, which is the join of R1.4.
 *
 * Throws, like `distanceToProduction`, when a stage has an unknown destination
 * or is in a loop; validate with `validatePipelineGraph` first.
 */
export function layoutPipeline(stages: readonly StageNode[]): PipelineLayout {
  if (stages.length === 0) return { width: 0, height: 0, cards: [], connectors: [] }

  const distance = new Map<string, number>()
  for (const stage of stages) distance.set(stage.id, distanceToProduction(stages, stage.id))
  const maxDistance = Math.max(...distance.values())

  const columns: StageNode[][] = Array.from({ length: maxDistance + 1 }, () => [])
  for (const stage of stages) columns[maxDistance - distance.get(stage.id)!].push(stage)
  for (const column of columns) column.sort(byPosition)

  const boxes = new Map<string, CardBox>()
  let placedTop = Infinity
  let placedBottom = -Infinity
  columns.forEach((column, c) => {
    const stackHeight = column.length * CARD.height + (column.length - 1) * CARD.rowGap
    let top = 0
    if (c > 0) {
      const ids = new Set(column.map((s) => s.id))
      const inputs = columns[c - 1].filter((s) => s.destinationStageId !== null && ids.has(s.destinationStageId))
      let spanTop = placedTop
      let spanBottom = placedBottom
      if (inputs.length > 0) {
        spanTop = Math.min(...inputs.map((s) => boxes.get(s.id)!.y))
        spanBottom = Math.max(...inputs.map((s) => boxes.get(s.id)!.y + CARD.height))
      }
      top = Math.round((spanTop + spanBottom) / 2 - stackHeight / 2)
    }
    const x = c * (CARD.width + CARD.colGap)
    column.forEach((stage, row) => {
      const y = top + row * (CARD.height + CARD.rowGap)
      boxes.set(stage.id, { stageId: stage.id, column: c, row, x, y, w: CARD.width, h: CARD.height })
    })
    placedTop = Math.min(placedTop, top)
    placedBottom = Math.max(placedBottom, top + stackHeight)
  })

  // Shift so the topmost card sits at y = 0.
  const cards: CardBox[] = []
  for (const column of columns) {
    for (const stage of column) {
      const box = boxes.get(stage.id)!
      box.y -= placedTop
      cards.push(box)
    }
  }

  const connectors: Connector[] = []
  for (const column of columns) {
    for (const stage of column) {
      if (stage.destinationStageId === null) continue
      const src = boxes.get(stage.id)!
      const dst = boxes.get(stage.destinationStageId)!
      const sx = src.x + src.w
      const sy = src.y + src.h / 2
      const dx = dst.x
      const dy = dst.y + dst.h / 2
      const midX = sx + CARD.colGap / 2
      connectors.push({
        from: stage.id,
        to: dst.stageId,
        path: `M ${sx} ${sy} H ${midX} V ${dy} H ${dx}`,
        label: { x: sx + LABEL_OFFSET, y: sy },
      })
    }
  }

  return {
    width: columns.length * CARD.width + (columns.length - 1) * CARD.colGap,
    height: placedBottom - placedTop,
    cards,
    connectors,
  }
}

const EMPTY: ReadonlySet<string> = new Set()

/**
 * Ahead and behind User_Stories for each connector, keyed by the source stage
 * (R1.5). For stage `s` with destination `d`:
 * `ahead = present(s) − present(d)` and
 * `behind = (present(d) ∪ present(h) for every h in higherStages(d)) − present(s)`.
 * `presence` maps a stage id to the User_Story ids present there; a missing
 * entry means none. Ids are sorted so the result is stable.
 */
export function stageCounts(
  stages: readonly StageNode[],
  presence: ReadonlyMap<string, ReadonlySet<string>>,
): Map<string, { ahead: string[]; behind: string[] }> {
  const present = (id: string) => presence.get(id) ?? EMPTY
  const result = new Map<string, { ahead: string[]; behind: string[] }>()
  for (const stage of [...stages].sort(byPosition)) {
    const dest = stage.destinationStageId
    if (dest === null) continue
    const here = present(stage.id)
    const there = present(dest)
    const ahead = [...here].filter((story) => !there.has(story)).sort()
    const above = new Set(there)
    for (const higher of higherStages(stages, dest)) for (const story of present(higher)) above.add(story)
    const behind = [...above].filter((story) => !here.has(story)).sort()
    result.set(stage.id, { ahead, behind })
  }
  return result
}

export type StageStatus = 'succeeded' | 'running' | 'failed' | 'none'

/** Stage_Status from the latest Pipeline_Run into the stage, or `null` when none targeted it (R1.9). */
export function stageStatus(latestRunIntoStage: { status: PipelineRunStatus } | null): StageStatus {
  switch (latestRunIntoStage?.status) {
    case 'succeeded':
      return 'succeeded'
    case 'running':
      return 'running'
    case 'failed':
    case 'blocked':
      return 'failed'
    default:
      return 'none'
  }
}
