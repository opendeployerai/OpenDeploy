// Feature: local-projects-and-version-control, Property 32: A failed or canceled
// promotion restores prior stage status.
//
// Pure transitions (enterPromotion, markDeployed, restorePrior) and the
// storage-backed stage status service on MemoryStorage are checked against the
// same model: entering a promotion remembers the original value and promotion
// id, a failed or canceled run puts them back, and only the promotion that set
// `in_promotion` can restore it.
//
// **Validates: Requirements 23.4**

import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { MemoryStorage } from '../storage/memory'
import { createStageStatusService, defaultStatus, enterPromotion, markDeployed, restorePrior } from './status'
import type { Promotion, StoryStageStatus } from './types'

const RUNS = { numRuns: 100 }

const promotionIdArb = fc.integer({ min: 1, max: 9999 }).map((n) => `P${String(n).padStart(4, '0')}`)
const AT = '2025-01-01T00:00:00.000Z'
const LATER = '2025-01-02T00:00:00.000Z'

/** A status that is not mid-promotion: the default or a deployed one. */
const settledArb: fc.Arbitrary<StoryStageStatus> = fc.oneof(
  fc.constant(defaultStatus('US-0001', 'stage-1')),
  promotionIdArb.map(
    (promotionId): StoryStageStatus => ({
      ...defaultStatus('US-0001', 'stage-1'),
      value: 'deployed',
      promotionId,
      updatedAt: '2024-12-31T00:00:00.000Z',
    }),
  ),
)

/** Two distinct promotion ids. */
const twoIdsArb = fc.tuple(promotionIdArb, promotionIdArb).filter(([a, b]) => a !== b)

const sameOutcome = (a: StoryStageStatus, b: StoryStageStatus) =>
  a.value === b.value && a.promotionId === b.promotionId

describe('Property 32: failed or canceled promotion restores prior stage status (pure)', () => {
  it('enterPromotion then restorePrior returns the original value and promotion id', () => {
    fc.assert(
      fc.property(settledArb, promotionIdArb, (original, pid) => {
        const entered = enterPromotion(original, pid, AT)
        expect(entered.value).toBe('in_promotion')
        expect(entered.promotionId).toBe(pid)
        const restored = restorePrior(entered, pid, LATER)
        expect(sameOutcome(restored, original)).toBe(true)
        expect(restored.priorValue).toBeNull()
        expect(restored.priorPromotionId).toBeNull()
      }),
      RUNS,
    )
  })

  it('repeated enterPromotion for the same promotion keeps the original prior', () => {
    fc.assert(
      fc.property(settledArb, promotionIdArb, fc.integer({ min: 1, max: 5 }), (original, pid, times) => {
        const once = enterPromotion(original, pid, AT)
        let current = once
        for (let i = 0; i < times; i++) current = enterPromotion(current, pid, LATER)
        expect(current.priorValue).toBe(once.priorValue)
        expect(current.priorPromotionId).toBe(once.priorPromotionId)
        expect(sameOutcome(restorePrior(current, pid, LATER), original)).toBe(true)
      }),
      RUNS,
    )
  })

  it('restorePrior is a no-op unless this promotion set in_promotion', () => {
    fc.assert(
      fc.property(settledArb, promotionIdArb, (settled, pid) => {
        expect(restorePrior(settled, pid, LATER)).toEqual(settled)
      }),
      RUNS,
    )
  })

  it('restorePrior by a different promotion leaves in_promotion untouched', () => {
    fc.assert(
      fc.property(settledArb, twoIdsArb, (settled, [mine, other]) => {
        const entered = enterPromotion(settled, mine, AT)
        expect(restorePrior(entered, other, LATER)).toEqual(entered)
      }),
      RUNS,
    )
  })

  it('markDeployed clears the prior fields', () => {
    fc.assert(
      fc.property(settledArb, promotionIdArb, (original, pid) => {
        const deployed = markDeployed(enterPromotion(original, pid, AT), pid, LATER)
        expect(deployed.priorValue).toBeNull()
        expect(deployed.priorPromotionId).toBeNull()
      }),
      RUNS,
    )
  })

  it('a success path ends deployed with the promotion id', () => {
    fc.assert(
      fc.property(settledArb, promotionIdArb, (original, pid) => {
        const deployed = markDeployed(enterPromotion(original, pid, AT), pid, LATER)
        expect(deployed.value).toBe('deployed')
        expect(deployed.promotionId).toBe(pid)
        expect(deployed.updatedAt).toBe(LATER)
        // A later restore by the same promotion changes nothing.
        expect(restorePrior(deployed, pid, AT)).toEqual(deployed)
      }),
      RUNS,
    )
  })
})

describe('Property 32: failed or canceled promotion restores prior stage status (service on MemoryStorage)', () => {
  const STAGE = 'stage-dest'
  let PROJECT = ''

  const promotionFor = (id: string, storyIds: string[]): Promotion => ({
    id,
    projectId: PROJECT,
    sourceStageId: 'stage-src',
    destStageId: STAGE,
    storyIds,
    branch: `promotion/${id}-x`,
    state: 'created',
    isBackPromotion: false,
    deploymentId: null,
    createdAt: AT,
  })

  /** Per-story original: either never deployed or deployed by some promotion. */
  const originalsArb = fc.array(fc.option(promotionIdArb, { nil: null }), { minLength: 1, maxLength: 5 })

  async function seed(originals: (string | null)[]) {
    const storage = new MemoryStorage()
    const service = createStageStatusService({ storage: () => storage, now: () => new Date(AT) })
    const project = await storage.projects.create({
      mode: 'cli',
      label: 'App',
      root: '/work/app',
      defaultPackageDir: 'force-app',
    })
    PROJECT = project.id
    const storyIds = originals.map((_, i) => `US-${String(i + 1).padStart(4, '0')}`)
    for (let i = 0; i < originals.length; i++) {
      const promotionId = originals[i]
      if (promotionId === null) continue
      await storage.storyStageStatuses.set(PROJECT, {
        ...defaultStatus(storyIds[i], STAGE),
        value: 'deployed',
        promotionId,
        updatedAt: '2024-12-31T00:00:00.000Z',
      })
    }
    return { service, storyIds }
  }

  const find = (all: StoryStageStatus[], storyId: string) =>
    all.find((s) => s.storyId === storyId && s.stageId === STAGE) ?? defaultStatus(storyId, STAGE)

  it('enter then restore puts every included story back to its original status', async () => {
    await fc.assert(
      fc.asyncProperty(originalsArb, promotionIdArb, async (originals, pid) => {
        const { service, storyIds } = await seed(originals)
        const promotion = promotionFor(pid, storyIds)
        await service.enterPromotion(promotion)
        await service.enterPromotion(promotion) // resumed run keeps the original prior
        const during = await service.forProject(PROJECT)
        for (const id of storyIds) {
          expect(find(during, id).value).toBe('in_promotion')
          expect(find(during, id).promotionId).toBe(pid)
        }
        await service.restorePrior(promotion)
        const after = await service.forProject(PROJECT)
        storyIds.forEach((id, i) => {
          const s = find(after, id)
          expect(s.value).toBe(originals[i] === null ? 'not_present' : 'deployed')
          expect(s.promotionId).toBe(originals[i])
          expect(s.priorValue).toBeNull()
          expect(s.priorPromotionId).toBeNull()
        })
      }),
      RUNS,
    )
  })

  it('restorePrior by another promotion changes nothing in storage', async () => {
    await fc.assert(
      fc.asyncProperty(originalsArb, twoIdsArb, async (originals, [mine, other]) => {
        const { service, storyIds } = await seed(originals)
        await service.enterPromotion(promotionFor(mine, storyIds))
        const before = await service.forProject(PROJECT)
        await service.restorePrior(promotionFor(other, storyIds))
        expect(await service.forProject(PROJECT)).toEqual(before)
      }),
      RUNS,
    )
  })

  it('success path ends deployed with the promotion id and no prior fields', async () => {
    await fc.assert(
      fc.asyncProperty(originalsArb, promotionIdArb, async (originals, pid) => {
        const { service, storyIds } = await seed(originals)
        const promotion = promotionFor(pid, storyIds)
        await service.enterPromotion(promotion)
        await service.markDeployed(promotion, LATER)
        await service.restorePrior(promotion) // no-op after success
        const after = await service.forProject(PROJECT)
        for (const id of storyIds) {
          const s = find(after, id)
          expect(s.value).toBe('deployed')
          expect(s.promotionId).toBe(pid)
          expect(s.priorValue).toBeNull()
          expect(s.priorPromotionId).toBeNull()
        }
      }),
      RUNS,
    )
  })
})
