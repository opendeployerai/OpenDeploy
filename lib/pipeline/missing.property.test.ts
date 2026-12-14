// Feature: local-projects-and-version-control, Property 25: Missing-stories presence is a correct set difference
// **Validates: Requirements 22.1, 22.2, 22.5, 23.5**
import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { missingStories, statusMissing, featureBranchFor } from './missing'
import { buildBoard, currentStage, isPresent, orderedStages } from './status'
import type { Pipeline, StageStatusValue, StoryStageStatus, UserStory } from './types'

const VALUES: StageStatusValue[] = ['not_present', 'in_promotion', 'deployed']

const scenario = fc
  .record({
    stageCount: fc.integer({ min: 2, max: 6 }),
    storyCount: fc.integer({ min: 0, max: 8 }),
  })
  .chain(({ stageCount, storyCount }) =>
    fc.record({
      stageCount: fc.constant(stageCount),
      starts: fc.array(fc.integer({ min: 0, max: stageCount - 1 }), { minLength: storyCount, maxLength: storyCount }),
      values: fc.array(fc.array(fc.constantFrom(...VALUES), { minLength: stageCount, maxLength: stageCount }), {
        minLength: storyCount,
        maxLength: storyCount,
      }),
      // Whether the ancestry oracle says yes for (story, stage).
      ancestry: fc.array(fc.array(fc.boolean(), { minLength: stageCount, maxLength: stageCount }), {
        minLength: storyCount,
        maxLength: storyCount,
      }),
      target: fc.integer({ min: 0, max: stageCount - 1 }),
      shuffle: fc.boolean(),
    }),
  )
  .map((s) => {
    const pipeline: Pipeline = {
      id: 'p1',
      projectId: 'proj',
      mainBranch: `b${s.stageCount - 1}`,
      autoValidate: false,
      stages: Array.from({ length: s.stageCount }, (_, i) => ({
        id: `s${i}`,
        pipelineId: 'p1',
        position: i,
        environmentId: `e${i}`,
        envBranch: `b${i}`,
        autoValidate: false,
        stageType: i === s.stageCount - 1 ? ('production' as const) : i === 0 ? ('build' as const) : ('test' as const),
        destinationStageId: i === s.stageCount - 1 ? null : `s${i + 1}`,
      })),
    }
    if (s.shuffle) pipeline.stages.reverse() // order must come from `position`
    const stories: UserStory[] = s.starts.map((start, i) => ({
      id: `US-${String(i + 1).padStart(4, '0')}`,
      projectId: 'proj',
      title: `Story ${i}`,
      startStageId: `s${start}`,
      changeList: [],
      createdAt: '2024-01-01T00:00:00.000Z',
    }))
    const statuses: StoryStageStatus[] = []
    stories.forEach((story, i) =>
      s.values[i].forEach((value, j) =>
        statuses.push({
          storyId: story.id,
          stageId: `s${j}`,
          value,
          promotionId: null,
          updatedAt: null,
          priorValue: null,
          priorPromotionId: null,
        }),
      ),
    )
    const oracle = new Map<string, boolean>()
    stories.forEach((story, i) =>
      s.ancestry[i].forEach((yes, j) => oracle.set(`${featureBranchFor(story.id)}|b${j}`, yes)),
    )
    return { pipeline, stories, statuses, oracle, target: `s${s.target}`, targetIndex: s.target }
  })

describe('Property 25: missing-stories presence is a correct set difference', () => {
  it('matches the reference definitions of presence, missing, and current stage', async () => {
    await fc.assert(
      fc.asyncProperty(scenario, async ({ pipeline, stories, statuses, oracle, target, targetIndex }) => {
        const index = (stageId: string) => Number(stageId.slice(1))
        const deployed = (storyId: string, stageIdx: number) =>
          statuses.some((x) => x.storyId === storyId && x.stageId === `s${stageIdx}` && x.value === 'deployed')
        const present = (story: UserStory, stageIdx: number) =>
          index(story.startStageId) === stageIdx || deployed(story.id, stageIdx)
        const stageCount = pipeline.stages.length

        // Presence (R22.1).
        for (const story of stories) {
          for (let j = 0; j < stageCount; j++) {
            expect(isPresent(story, `s${j}`, statuses)).toBe(present(story, j))
          }
        }

        // Status-only set difference (R22.1, R22.2), in story id order.
        const expectedStatus = stories.filter(
          (story) =>
            !present(story, targetIndex) &&
            Array.from({ length: stageCount - targetIndex - 1 }, (_, k) => targetIndex + 1 + k).some((j) =>
              present(story, j),
            ),
        )
        const byStatus = statusMissing(pipeline, target, statuses, stories)
        expect(byStatus.map((x) => x.id)).toEqual(expectedStatus.map((x) => x.id))

        // Git-confirmed set: ancestor of the env branch of some higher present stage.
        const asked: string[] = []
        const isAncestor = async (feature: string, env: string) => {
          asked.push(`${feature}|${env}`)
          return oracle.get(`${feature}|${env}`) ?? false
        }
        const confirmed = await missingStories(pipeline, target, statuses, stories, isAncestor)
        const expectedConfirmed = expectedStatus.filter((story) =>
          Array.from({ length: stageCount - targetIndex - 1 }, (_, k) => targetIndex + 1 + k).some(
            (j) => present(story, j) && oracle.get(`${featureBranchFor(story.id)}|b${j}`) === true,
          ),
        )
        expect(confirmed.map((x) => x.id)).toEqual(expectedConfirmed.map((x) => x.id))
        // Git is never asked about the target stage or lower, nor about absent stages.
        for (const q of asked) {
          const j = Number(q.split('|')[1].slice(1))
          expect(j).toBeGreaterThan(targetIndex)
        }
        // Any story already present in the target is never offered (R22.5 rejection basis).
        for (const story of confirmed) expect(present(story, targetIndex)).toBe(false)

        // Current stage is the last present stage in pipeline order (R23.5).
        for (const story of stories) {
          let last = -1
          for (let j = 0; j < stageCount; j++) if (present(story, j)) last = j
          expect(currentStage(pipeline, statuses, story).id).toBe(`s${Math.max(last, 0)}`)
        }

        // The board's missing column agrees with the status-only set.
        const board = buildBoard(pipeline, stories, statuses)
        const column = board[targetIndex]
        expect(orderedStages(pipeline)[targetIndex].id).toBe(target)
        expect(column.missing.map((x) => x.id)).toEqual(expectedStatus.map((x) => x.id))
      }),
      { numRuns: 200 },
    )
  })
})
