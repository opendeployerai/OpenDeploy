// Feature: local-projects-and-version-control, Property 19: Story and promotion ids are sequenced per project
//
// A generated interleaving of userStories.create and promotions.create calls
// across several projects (including calls that must fail: bad titles, unknown
// projects, a second active promotion) is applied to MemoryStorage and to
// SqliteStorage(':memory:'). A per-project counter model predicts every id:
// successful creates get max + 1 in their own project, failed creates consume
// nothing, and no id is ever reused. Storage writes promotion ids as `P%04d`
// (the design text says `P-NNNN`; the implemented and tested format is `P0001`).
//
// **Validates: Requirements 14.1, 19.1**

import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { StorageConstraintError } from '../storage/errors'
import { MemoryStorage } from '../storage/memory'
import { SqliteStorage } from '../storage/sqlite'
import type { Storage } from '../storage/types'
import { formatStoryId, nextStoryId } from './stories'

const PROJECTS = 3

type Op =
  | { op: 'story'; project: number; title: string; stage: number }
  | { op: 'storyUnknownProject' }
  | { op: 'promo'; project: number; finish: boolean }

const validTitle = fc.constantFrom('Login page', 'Fix bug', 'x'.repeat(80))
const badTitle = fc.constantFrom('', 'x'.repeat(81))
const project = fc.nat({ max: PROJECTS - 1 })

const operation: fc.Arbitrary<Op> = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.record({ op: fc.constant('story' as const), project, title: validTitle, stage: fc.nat({ max: 1 }) }),
  },
  {
    weight: 1,
    arbitrary: fc.record({ op: fc.constant('story' as const), project, title: badTitle, stage: fc.nat({ max: 1 }) }),
  },
  { weight: 1, arbitrary: fc.constant<Op>({ op: 'storyUnknownProject' }) },
  // finish=false leaves the promotion active, so the next promo in that project must fail.
  { weight: 4, arbitrary: fc.record({ op: fc.constant('promo' as const), project, finish: fc.boolean() }) },
)

const formatPromotionId = (n: number) => `P${String(n).padStart(4, '0')}`

async function runSequence(storage: Storage, ops: Op[]): Promise<void> {
  const projects: { id: string; stages: string[] }[] = []
  for (let i = 0; i < PROJECTS; i++) {
    const p = await storage.projects.create({
      mode: 'cli',
      label: `P${i}`,
      root: `/work/p${i}`,
      defaultPackageDir: 'force-app',
    })
    const pipeline = await storage.pipelines.save({
      projectId: p.id,
      mainBranch: 'main',
      stages: [
        { environmentId: 'env-int', envBranch: 'int' },
        { environmentId: 'env-uat', envBranch: 'uat' },
      ],
    })
    projects.push({ id: p.id, stages: pipeline.stages.map((s) => s.id) })
  }

  // Model: how many ids each project has handed out, and its active promotion.
  const storyCount = projects.map(() => 0)
  const promoCount = projects.map(() => 0)
  const active: (string | null)[] = projects.map(() => null)

  for (const op of ops) {
    if (op.op === 'storyUnknownProject') {
      await expect(
        storage.userStories.create({ projectId: 'no-such-project', title: 'A', startStageId: 's' }),
      ).rejects.toBeInstanceOf(StorageConstraintError)
      continue
    }

    const { id: projectId, stages } = projects[op.project]

    if (op.op === 'story') {
      const startStageId = stages[op.stage]
      const before = (await storage.userStories.list(projectId)).map((s) => s.id)
      const valid = op.title.length >= 1 && op.title.length <= 80
      if (!valid) {
        await expect(
          storage.userStories.create({ projectId, title: op.title, startStageId }),
        ).rejects.toMatchObject({ constraint: 'story_title_length' })
        continue
      }
      const story = await storage.userStories.create({ projectId, title: op.title, startStageId })
      storyCount[op.project] += 1
      expect(story.id).toBe(formatStoryId(storyCount[op.project]))
      expect(story.id).toBe(nextStoryId(before))
      expect(before).not.toContain(story.id)
      expect(story.changeList).toEqual([])
      expect(story.startStageId).toBe(startStageId)
      continue
    }

    // promo
    const input = {
      projectId,
      sourceStageId: stages[0],
      destStageId: stages[1],
      storyIds: [],
      isBackPromotion: false,
      destEnvBranch: 'uat',
    }
    if (active[op.project] !== null) {
      await expect(storage.promotions.create(input)).rejects.toMatchObject({ constraint: 'promotion_active' })
      // Finish the active one so later promos in this project can proceed.
      await storage.promotions.setState(projectId, active[op.project]!, 'completed')
      active[op.project] = null
      continue
    }
    const promotion = await storage.promotions.create(input)
    promoCount[op.project] += 1
    expect(promotion.id).toBe(formatPromotionId(promoCount[op.project]))
    if (op.finish) await storage.promotions.setState(projectId, promotion.id, 'completed')
    else active[op.project] = promotion.id
  }

  // Final state: each project's ids are exactly 1..n in increasing order, no gaps or repeats.
  for (const [i, p] of projects.entries()) {
    const storyIds = (await storage.userStories.list(p.id)).map((s) => s.id)
    expect(storyIds).toEqual(Array.from({ length: storyCount[i] }, (_, k) => formatStoryId(k + 1)))
    const promoIds = (await storage.promotions.list(p.id)).map((x) => x.id)
    expect(promoIds).toEqual(Array.from({ length: promoCount[i] }, (_, k) => formatPromotionId(k + 1)))
  }
}

describe('Property 19: Story and promotion ids are sequenced per project', () => {
  const ops = fc.array(operation, { minLength: 1, maxLength: 40 })

  it('MemoryStorage allocates US-NNNN and PNNNN per project with no gaps or reuse', async () => {
    await fc.assert(
      fc.asyncProperty(ops, async (sequence) => {
        await runSequence(new MemoryStorage(), sequence)
      }),
      { numRuns: 100 },
    )
  })

  it('SqliteStorage allocates US-NNNN and PNNNN per project with no gaps or reuse', async () => {
    await fc.assert(
      fc.asyncProperty(ops, async (sequence) => {
        const storage = new SqliteStorage({ path: ':memory:' })
        try {
          await runSequence(storage, sequence)
        } finally {
          storage.close()
        }
      }),
      { numRuns: 100 },
    )
  })
})

describe('story id helpers', () => {
  it('formats and advances ids', () => {
    expect(formatStoryId(1)).toBe('US-0001')
    expect(formatStoryId(12345)).toBe('US-12345')
    expect(nextStoryId([])).toBe('US-0001')
    expect(nextStoryId(['US-0001', 'US-0007', 'junk', 'P0009'])).toBe('US-0008')
  })
})
