/**
 * Promotion rules on a branching pipeline (pipeline-project-ux-and-org-tracking
 * R2.7-R2.9): DEV -> INT -> TESTING -> PROD, with HOTFIX -> PROD. "Higher" and
 * "lower" follow destination links, so HOTFIX is neither above nor below the
 * DEV/INT/TESTING lane even though its position is after TESTING.
 */

import { describe, expect, it } from 'vitest'
import { missingStories, statusMissing, type AncestryPredicate } from './missing'
import { startingStages } from './stories'
import { buildBoard, currentStage, defaultStatus } from './status'
import type { Pipeline, PipelineStage, StoryStageStatus, UserStory } from './types'

const stage = (id: string, position: number, destinationStageId: string | null, stageType: PipelineStage['stageType']): PipelineStage => ({
  id,
  pipelineId: 'pl',
  position,
  environmentId: `env-${id}`,
  envBranch: id === 'prod' ? 'main' : id,
  autoValidate: false,
  stageType,
  destinationStageId,
})

const pipeline: Pipeline = {
  id: 'pl',
  projectId: 'p1',
  mainBranch: 'main',
  autoValidate: false,
  stages: [
    stage('dev', 0, 'int', 'build'),
    stage('int', 1, 'testing', 'test'),
    stage('testing', 2, 'prod', 'test'),
    stage('hotfix', 3, 'prod', 'build'),
    stage('prod', 4, null, 'production'),
  ],
}

const story = (id: string, startStageId: string): UserStory => ({ id, projectId: 'p1', title: id, startStageId, changeList: [], createdAt: 'now' })

const deployed = (storyId: string, stageId: string): StoryStageStatus => ({ ...defaultStatus(storyId, stageId), value: 'deployed', promotionId: 'P0001' })

const ids = (stories: UserStory[]) => stories.map((s) => s.id)

describe('starting stages (R2.9)', () => {
  it('offers every non-production stage, including the hotfix lane, in pipeline order', () => {
    expect(startingStages(pipeline).map((s) => s.id)).toEqual(['dev', 'int', 'testing', 'hotfix'])
  })
})

describe('current stage (R2.8, R23.5)', () => {
  it('is the highest stage by destination links, not by position', () => {
    const a = story('US-0001', 'hotfix')
    expect(currentStage(pipeline, [], a).id).toBe('hotfix')
    expect(currentStage(pipeline, [deployed(a.id, 'prod')], a).id).toBe('prod')
    const b = story('US-0002', 'dev')
    expect(currentStage(pipeline, [deployed(b.id, 'int')], b).id).toBe('int')
  })
})

describe('missing stories (R2.8, R22.1, R22.2)', () => {
  it('counts only Higher_Stages reached by destination links', () => {
    const hot = story('US-0001', 'hotfix') // deployed to prod from the hotfix lane
    const test = story('US-0002', 'testing') // still in testing
    const statuses = [deployed(hot.id, 'prod')]
    const stories = [hot, test]
    // hot reached prod, which is above every stage; it is missing everywhere but hotfix and prod.
    expect(ids(statusMissing(pipeline, 'dev', statuses, stories))).toEqual(['US-0001', 'US-0002'])
    expect(ids(statusMissing(pipeline, 'testing', statuses, stories))).toEqual(['US-0001'])
    // testing is not a Higher_Stage of hotfix, so the testing story is not missing there.
    expect(ids(statusMissing(pipeline, 'hotfix', statuses, stories))).toEqual([])
    expect(statusMissing(pipeline, 'prod', statuses, stories)).toEqual([])
  })

  it('asks Git only about Higher_Stages where the story is present', async () => {
    const calls: string[] = []
    const isAncestor: AncestryPredicate = async (feature, env) => {
      calls.push(`${feature}@${env}`)
      return true
    }
    const test = story('US-0002', 'testing')
    expect(ids(await missingStories(pipeline, 'int', [], [test], isAncestor))).toEqual(['US-0002'])
    expect(calls).toEqual(['feature/US-0002@testing'])
    calls.length = 0
    expect(await missingStories(pipeline, 'hotfix', [], [test], isAncestor)).toEqual([])
    expect(calls).toEqual([])
  })

  it('puts the same stories in the board columns', () => {
    const hot = story('US-0001', 'hotfix')
    const test = story('US-0002', 'testing')
    const board = buildBoard(pipeline, [hot, test], [deployed(hot.id, 'prod')])
    const missing = Object.fromEntries(board.map((c) => [c.stage.id, ids(c.missing)]))
    expect(missing).toEqual({ dev: ['US-0001', 'US-0002'], int: ['US-0001', 'US-0002'], testing: ['US-0001'], hotfix: [], prod: [] })
    const cards = Object.fromEntries(board.map((c) => [c.stage.id, c.cards.map((k) => k.story.id)]))
    expect(cards).toMatchObject({ prod: ['US-0001'], testing: ['US-0002'], hotfix: [] })
  })
})
