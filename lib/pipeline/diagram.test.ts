import { describe, expect, it } from 'vitest'
import { CARD, layoutPipeline, stageCounts, stageStatus } from './diagram'
import { fromLinear, type StageNode } from './graph'

const node = (id: string, position: number, destinationStageId: string | null, stageType: StageNode['stageType']) => ({
  id,
  position,
  destinationStageId,
  stageType,
})

// dev1, dev2 -> qa -> prod; hotfix -> prod
const tree: StageNode[] = [
  node('dev1', 0, 'qa', 'build'),
  node('dev2', 1, 'qa', 'build'),
  node('qa', 2, 'prod', 'test'),
  node('hotfix', 3, 'prod', 'build'),
  node('prod', 4, null, 'production'),
]

describe('layoutPipeline', () => {
  it('returns an empty layout for no stages', () => {
    expect(layoutPipeline([])).toEqual({ width: 0, height: 0, cards: [], connectors: [] })
  })

  it('places a linear pipeline in one row, production on the right (R1.3)', () => {
    const layout = layoutPipeline(fromLinear([{ id: 'a', position: 0 }, { id: 'b', position: 1 }, { id: 'c', position: 2 }]))
    expect(layout.cards.map((c) => [c.stageId, c.column, c.y])).toEqual([
      ['a', 0, 0],
      ['b', 1, 0],
      ['c', 2, 0],
    ])
    expect(layout.width).toBe(3 * CARD.width + 2 * CARD.colGap)
    expect(layout.height).toBe(CARD.height)
    expect(layout.connectors[0].path).toBe(
      `M ${CARD.width} ${CARD.height / 2} H ${CARD.width + CARD.colGap / 2} V ${CARD.height / 2} H ${CARD.width + CARD.colGap}`,
    )
  })

  it('stacks stages sharing a destination and joins their connectors (R1.4)', () => {
    const layout = layoutPipeline(tree)
    const box = (id: string) => layout.cards.find((c) => c.stageId === id)!
    expect([box('dev1').column, box('dev2').column]).toEqual([0, 0])
    expect([box('qa').column, box('hotfix').column, box('prod').column]).toEqual([1, 1, 2])
    expect([box('qa').row, box('hotfix').row]).toEqual([0, 1])
    expect(box('dev2').y - box('dev1').y).toBe(CARD.height + CARD.rowGap)

    // Column 1 (qa, hotfix) is centered on its inputs dev1/dev2; prod on qa/hotfix.
    expect(box('qa').y + box('hotfix').y).toBe(box('dev1').y + box('dev2').y)
    expect(box('prod').y + CARD.height / 2).toBe((box('qa').y + box('hotfix').y + CARD.height) / 2)

    const intoQa = layout.connectors.filter((c) => c.to === 'qa')
    const vertical = (path: string) => path.split(' H ')[1].split(' V ')[0]
    expect(intoQa).toHaveLength(2)
    expect(vertical(intoQa[0].path)).toBe(vertical(intoQa[1].path))
    expect(intoQa[0].path.endsWith(`V ${box('qa').y + CARD.height / 2} H ${box('qa').x}`)).toBe(true)

    for (const card of layout.cards) {
      expect(card.y).toBeGreaterThanOrEqual(0)
      expect(card.y + card.h).toBeLessThanOrEqual(layout.height)
      expect(card.x + card.w).toBeLessThanOrEqual(layout.width)
    }
  })

  it('anchors the label just right of the source card (R1.5)', () => {
    const layout = layoutPipeline(tree)
    const src = layout.cards.find((c) => c.stageId === 'hotfix')!
    const connector = layout.connectors.find((c) => c.from === 'hotfix')!
    expect(connector.label.y).toBe(src.y + src.h / 2)
    expect(connector.label.x).toBeGreaterThan(src.x + src.w)
    expect(connector.label.x).toBeLessThan(src.x + src.w + CARD.colGap / 2)
  })
})

describe('stageCounts (R1.5)', () => {
  it('counts ahead against the destination and behind against the destination and its higher stages', () => {
    const presence = new Map<string, Set<string>>([
      ['dev1', new Set(['s1', 's2', 's3'])],
      ['qa', new Set(['s1', 's4'])],
      ['prod', new Set(['s5'])],
    ])
    const counts = stageCounts(tree, presence)
    expect(counts.get('dev1')).toEqual({ ahead: ['s2', 's3'], behind: ['s4', 's5'] })
    expect(counts.get('dev2')).toEqual({ ahead: [], behind: ['s1', 's4', 's5'] })
    expect(counts.get('qa')).toEqual({ ahead: ['s1', 's4'], behind: ['s5'] })
    expect(counts.get('hotfix')).toEqual({ ahead: [], behind: ['s5'] })
    expect(counts.has('prod')).toBe(false)
  })
})

describe('stageStatus (R1.9)', () => {
  it('maps run statuses to stage statuses', () => {
    expect(stageStatus({ status: 'succeeded' })).toBe('succeeded')
    expect(stageStatus({ status: 'running' })).toBe('running')
    expect(stageStatus({ status: 'failed' })).toBe('failed')
    expect(stageStatus({ status: 'blocked' })).toBe('failed')
    expect(stageStatus({ status: 'canceled' })).toBe('none')
    expect(stageStatus(null)).toBe('none')
  })
})
