import { describe, expect, it } from 'vitest'

import {
  anyRunActive,
  compareRunsLatestFirst,
  diagramStageFields,
  latestRunIntoStage,
  presenceFromBoard,
  RECENT_RUNS_PER_STAGE,
  runsByDestination,
  stageAvailability,
  type DiagramRunInput,
} from './diagram-view'
import type { StageNode } from './graph'
import { buildBoard } from './status'
import type { Pipeline, PipelineRunStatus, PipelineStage, StoryStageStatus, UserStory } from './types'

// Reference shape: DEV → INT → TESTING → PROD and HOTFIX → PROD.
const SHAPE: [string, string | null, StageNode['stageType']][] = [
  ['dev', 'int', 'build'],
  ['hotfix', 'prod', 'build'],
  ['int', 'testing', 'test'],
  ['testing', 'prod', 'test'],
  ['prod', null, 'production'],
]
const stages: PipelineStage[] = SHAPE.map(([id, dest, stageType], position) => ({
  id,
  pipelineId: 'pl',
  position,
  environmentId: `env-${id}`,
  envBranch: id,
  autoValidate: false,
  stageType,
  destinationStageId: dest,
}))
const pipeline: Pipeline = { id: 'pl', projectId: 'p', mainBranch: 'prod', autoValidate: false, stages }

function story(id: string, startStageId: string): UserStory {
  return { id, projectId: 'p', title: id, startStageId, changeList: [], createdAt: '2026-01-01T00:00:00.000Z' }
}

function deployed(storyId: string, stageId: string): StoryStageStatus {
  return { storyId, stageId, value: 'deployed', promotionId: 'P1', updatedAt: null, priorValue: null, priorPromotionId: null }
}

let runSeq = 0
function run(destStageId: string, status: PipelineRunStatus, startedAt: string, id = `r${++runSeq}`): DiagramRunInput {
  return { id, promotionId: `P-${id}`, sourceStageId: 'x', destStageId, storyIds: [], status, startedAt, finishedAt: null }
}

describe('latest run into a stage', () => {
  it('picks the run that started last, ignoring other destinations', () => {
    const runs = [
      run('int', 'failed', '2026-01-01T10:00:00.000Z'),
      run('int', 'succeeded', '2026-01-01T12:00:00.000Z', 'late'),
      run('prod', 'running', '2026-01-01T13:00:00.000Z'),
      run('int', 'running', '2026-01-01T11:00:00.000Z'),
    ]
    expect(latestRunIntoStage(runs, 'int')?.id).toBe('late')
    expect(latestRunIntoStage(runs, 'dev')).toBeNull()
  })

  it('breaks a start-time tie by id so the choice is stable', () => {
    const a = run('int', 'failed', '2026-01-01T10:00:00.000Z', 'a')
    const b = run('int', 'succeeded', '2026-01-01T10:00:00.000Z', 'b')
    expect(latestRunIntoStage([a, b], 'int')?.id).toBe('b')
    expect(latestRunIntoStage([b, a], 'int')?.id).toBe('b')
    expect(compareRunsLatestFirst(a, b)).toBeGreaterThan(0)
  })

  it('compares times, not strings, and sorts each destination latest first', () => {
    const z = run('int', 'failed', '2026-01-01T10:00:00Z', 'z')
    const ms = run('int', 'succeeded', '2026-01-01T10:00:00.500Z', 'ms')
    expect(runsByDestination([z, ms]).get('int')!.map((r) => r.id)).toEqual(['ms', 'z'])
  })
})

describe('anyRunActive', () => {
  it('is true only while some run is running', () => {
    expect(anyRunActive([])).toBe(false)
    expect(anyRunActive([{ status: 'failed' }, { status: 'blocked' }])).toBe(false)
    expect(anyRunActive([{ status: 'succeeded' }, { status: 'running' }])).toBe(true)
  })
})

describe('stageAvailability', () => {
  it('is available when the Environment is available', () => {
    expect(stageAvailability({ label: 'QA' }, { available: true })).toEqual({ available: true })
  })

  it('names the reason and the login command when unavailable', () => {
    const result = stageAvailability({ label: 'QA' }, { available: false, reason: 'disconnected', loginCommand: 'sf org login web --alias qa' })
    expect(result).toMatchObject({ available: false, reason: 'disconnected', loginCommand: 'sf org login web --alias qa' })
    expect(result.available === false && result.message).toContain('sf org login web --alias qa')
    expect(stageAvailability({ label: 'QA' }, { available: false, reason: 'not_authorized', loginCommand: null })).toMatchObject({
      reason: 'not_authorized',
    })
  })

  it('treats a missing Environment as removed and an unreadable org list as unknown', () => {
    expect(stageAvailability(null, null)).toMatchObject({ available: false, reason: 'removed' })
    expect(stageAvailability({ label: 'QA' }, null)).toMatchObject({ available: false, reason: 'orgs_unknown' })
  })
})

describe('diagramStageFields', () => {
  const stories = [story('US-0001', 'dev'), story('US-0002', 'dev'), story('US-0003', 'hotfix')]
  // US-0001 reached INT and TESTING; US-0003 went HOTFIX → PROD.
  const statuses = [deployed('US-0001', 'int'), deployed('US-0001', 'testing'), deployed('US-0003', 'prod')]
  const board = buildBoard(pipeline, stories, statuses)

  it('reads presence from the board by the starting-stage-or-deployed rule', () => {
    const presence = presenceFromBoard(board)
    expect([...presence.get('dev')!].sort()).toEqual(['US-0001', 'US-0002'])
    expect([...presence.get('testing')!]).toEqual(['US-0001'])
    expect([...presence.get('prod')!]).toEqual(['US-0003'])
    expect(presence.get('hotfix')!.has('US-0003')).toBe(true)
  })

  it('returns status, recent runs, counts, and availability per stage', () => {
    const runs = [
      run('int', 'succeeded', '2026-01-01T10:00:00.000Z'),
      run('testing', 'failed', '2026-01-01T11:00:00.000Z'),
      run('testing', 'running', '2026-01-01T12:00:00.000Z', 'newest'),
      run('prod', 'blocked', '2026-01-01T09:00:00.000Z'),
      run('hotfix', 'canceled', '2026-01-01T09:00:00.000Z'),
    ]
    const fields = diagramStageFields({
      stages,
      board,
      runs,
      availability: new Map([['int', { available: false, reason: 'disconnected', message: 'Disconnected.', loginCommand: null }]]),
    })
    expect(Object.fromEntries([...fields].map(([id, f]) => [id, f.status]))).toEqual({
      dev: 'none',
      hotfix: 'none',
      int: 'succeeded',
      testing: 'running',
      prod: 'failed',
    })
    expect(fields.get('testing')!.latestRun?.id).toBe('newest')
    expect(fields.get('testing')!.recentRuns.map((r) => r.id)).toEqual(['newest', runs[1].id])
    expect(fields.get('dev')!.counts).toEqual({ ahead: ['US-0002'], behind: ['US-0003'] })
    expect(fields.get('hotfix')!.counts).toEqual({ ahead: [], behind: [] })
    expect(fields.get('testing')!.counts).toEqual({ ahead: ['US-0001'], behind: ['US-0003'] })
    expect(fields.get('prod')!.counts).toBeNull()
    expect(fields.get('int')!.availability).toMatchObject({ available: false, reason: 'disconnected' })
    expect(fields.get('dev')!.availability).toEqual({ available: true })
  })

  it('reports the derived run status in summaries and caps the recent runs', () => {
    const many = Array.from({ length: RECENT_RUNS_PER_STAGE + 2 }, (_, i) =>
      run('int', 'running', `2026-01-01T1${i}:00:00.000Z`),
    )
    many[many.length - 1].viewStatus = 'awaiting_approval'
    const fields = diagramStageFields({ stages, board, runs: many, availability: new Map() })
    const int = fields.get('int')!
    expect(int.status).toBe('running')
    expect(int.latestRun?.status).toBe('awaiting_approval')
    expect(int.recentRuns).toHaveLength(RECENT_RUNS_PER_STAGE)
  })
})
