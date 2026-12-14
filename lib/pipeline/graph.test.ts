import { describe, expect, it } from 'vitest'
import {
  distanceToProduction,
  fromLinear,
  higherStages,
  lowerStages,
  productionStage,
  validatePipelineGraph,
  type StageNode,
} from './graph'

const node = (id: string, position: number, destinationStageId: string | null, stageType: StageNode['stageType']) => ({
  id,
  position,
  destinationStageId,
  stageType,
})

// dev -> qa -> uat -> prod, hotfix -> prod
const branching: StageNode[] = [
  node('dev', 0, 'qa', 'build'),
  node('qa', 1, 'uat', 'test'),
  node('uat', 2, 'prod', 'test'),
  node('hotfix', 3, 'prod', 'test'),
  node('prod', 4, null, 'production'),
]

describe('fromLinear', () => {
  it('makes a one-stage pipeline a single production stage', () => {
    expect(fromLinear([{ id: 'a', position: 0 }])).toEqual([node('a', 0, null, 'production')])
  })

  it('chains five stages by position: build, test, test, test, production', () => {
    const graph = fromLinear([
      { id: 'e', position: 4 },
      { id: 'a', position: 0 },
      { id: 'c', position: 2 },
      { id: 'b', position: 1 },
      { id: 'd', position: 3 },
    ])
    expect(graph).toEqual([
      node('a', 0, 'b', 'build'),
      node('b', 1, 'c', 'test'),
      node('c', 2, 'd', 'test'),
      node('d', 3, 'e', 'test'),
      node('e', 4, null, 'production'),
    ])
    expect(validatePipelineGraph(graph)).toEqual([])
  })
})

describe('validatePipelineGraph', () => {
  it('accepts a branching tree', () => {
    expect(validatePipelineGraph(branching)).toEqual([])
  })

  it('reports every issue together', () => {
    const issues = validatePipelineGraph([
      node('a', 0, 'b', 'build'),
      node('b', 1, 'a', 'production'),
      node('c', 2, 'c', 'test'),
      node('d', 3, 'missing', 'test'),
    ])
    expect(issues).toEqual([
      { kind: 'production_count', count: 0 },
      { kind: 'unknown_destination', stageId: 'd' },
      { kind: 'loop', stageIds: ['a', 'b'] },
      { kind: 'loop', stageIds: ['c'] },
      { kind: 'production_type', stageId: 'b' },
    ])
  })

  it('reports several stages without a destination and a wrong type on production', () => {
    expect(validatePipelineGraph([node('a', 0, null, 'build'), node('b', 1, null, 'production')])).toEqual([
      { kind: 'production_count', count: 2 },
      { kind: 'production_type', stageId: 'a' },
    ])
  })
})

describe('reachability', () => {
  it('finds production', () => {
    expect(productionStage(branching).id).toBe('prod')
    expect(() => productionStage([node('a', 0, 'b', 'build')])).toThrow()
  })

  it('computes higher and lower stages along destinations', () => {
    expect(higherStages(branching, 'dev')).toEqual(new Set(['qa', 'uat', 'prod']))
    expect(higherStages(branching, 'hotfix')).toEqual(new Set(['prod']))
    expect(higherStages(branching, 'prod')).toEqual(new Set())
    expect(lowerStages(branching, 'prod')).toEqual(new Set(['dev', 'qa', 'uat', 'hotfix']))
    expect(lowerStages(branching, 'uat')).toEqual(new Set(['dev', 'qa']))
  })

  it('measures distance to production', () => {
    expect(distanceToProduction(branching, 'dev')).toBe(3)
    expect(distanceToProduction(branching, 'hotfix')).toBe(1)
    expect(distanceToProduction(branching, 'prod')).toBe(0)
    expect(() => distanceToProduction([node('a', 0, 'a', 'test')], 'a')).toThrow()
  })
})
