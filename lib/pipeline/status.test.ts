import { describe, expect, it } from 'vitest'
import { MemoryStorage } from '../storage/memory'
import {
  buildBoard,
  createStageStatusService,
  currentStage,
  defaultStatus,
  enterPromotion,
  isPresent,
  markDeployed,
  restorePrior,
  stageDisplayValue,
} from './status'
import type { Promotion, StoryStageStatus } from './types'

const START = Date.parse('2025-01-01T00:00:00.000Z')

async function setup() {
  let tick = 0
  let idCounter = 0
  const now = () => new Date(START + 1000 * tick++)
  const storage = new MemoryStorage({ now, newId: () => `id-${++idCounter}` })
  const service = createStageStatusService({ storage: () => storage, now })
  const project = await storage.projects.create({
    mode: 'cli',
    label: 'App',
    root: '/work/app',
    defaultPackageDir: 'force-app',
  })
  const pipeline = await storage.pipelines.save({
    projectId: project.id,
    mainBranch: 'main',
    stages: [
      { environmentId: 'env-dev', envBranch: 'dev' },
      { environmentId: 'env-uat', envBranch: 'uat' },
      { environmentId: 'env-prod', envBranch: 'main' },
    ],
  })
  const [dev, uat, prod] = pipeline.stages
  const story = (title: string) => storage.userStories.create({ projectId: project.id, title, startStageId: dev.id })
  const a = await story('A')
  const b = await story('B')
  const promote = (destStageId: string, storyIds: string[]): Promise<Promotion> =>
    storage.promotions.create({
      projectId: project.id,
      sourceStageId: dev.id,
      destStageId,
      storyIds,
      isBackPromotion: false,
      destEnvBranch: 'x',
    })
  return { storage, service, project, pipeline, dev, uat, prod, a, b, promote }
}

const deployedIn = (storyId: string, stageId: string, promotionId = 'P0001'): StoryStageStatus => ({
  ...defaultStatus(storyId, stageId),
  value: 'deployed',
  promotionId,
  updatedAt: 'then',
})

describe('presence and current stage (Req 22.1, 23.5)', () => {
  it('treats the start stage and deployed stages as present', async () => {
    const { pipeline, dev, uat, prod, a } = await setup()
    const statuses = [deployedIn(a.id, uat.id), { ...defaultStatus(a.id, prod.id), value: 'in_promotion' as const }]
    expect(isPresent(a, dev.id, statuses)).toBe(true)
    expect(isPresent(a, uat.id, statuses)).toBe(true)
    expect(isPresent(a, prod.id, statuses)).toBe(false)
    expect(currentStage(pipeline, statuses, a).id).toBe(uat.id)
    expect(currentStage(pipeline, [], a).id).toBe(dev.id)
  })

  it('keeps the highest present stage after a back-promotion fills a lower one (Req 22.4)', async () => {
    const { pipeline, uat, prod, a } = await setup()
    const statuses = [deployedIn(a.id, prod.id), deployedIn(a.id, uat.id, 'P0002')]
    expect(currentStage(pipeline, statuses, a).id).toBe(prod.id)
  })
})

describe('buildBoard (Req 23.6, 22.2)', () => {
  it('lists one column per stage with each story under its current stage', async () => {
    const { pipeline, dev, uat, prod, a, b } = await setup()
    const board = buildBoard(pipeline, [b, a], [deployedIn(a.id, prod.id)])
    expect(board.map((c) => c.stage.id)).toEqual([dev.id, uat.id, prod.id])
    expect(board.map((c) => c.cards.map((card) => card.story.id))).toEqual([[b.id], [], [a.id]])
    expect(board[2].cards[0].statusHere).toBe('deployed')
    expect(board[2].cards[0].byStage).toEqual([
      { stageId: dev.id, value: 'not_present', display: 'not_present', present: true },
      { stageId: uat.id, value: 'not_present', display: 'not_present', present: false },
      { stageId: prod.id, value: 'deployed', display: 'deployed', present: true },
    ])
    // A is in prod and dev but not uat; B is only in its start stage.
    expect(board.map((c) => c.missing.map((s) => s.id))).toEqual([[], [a.id], []])
  })
})

describe('transitions (Req 23.2–23.4)', () => {
  it('enterPromotion remembers the prior value and is idempotent', () => {
    const prior = deployedIn('US-0001', 's', 'P0001')
    const entered = enterPromotion(prior, 'P0002', 't1')
    expect(entered).toMatchObject({
      value: 'in_promotion',
      promotionId: 'P0002',
      updatedAt: 't1',
      priorValue: 'deployed',
      priorPromotionId: 'P0001',
    })
    expect(enterPromotion(entered, 'P0002', 't2')).toEqual(entered)
    expect(restorePrior(entered, 'P0002', 't3')).toEqual({ ...prior, updatedAt: 't3' })
  })

  it('restorePrior leaves statuses set by other promotions alone', () => {
    const entered = enterPromotion(defaultStatus('US-0001', 's'), 'P0001', 't1')
    expect(restorePrior(entered, 'P0009', 't2')).toEqual(entered)
    expect(restorePrior(entered, 'P0001', 't2')).toEqual({ ...defaultStatus('US-0001', 's'), updatedAt: 't2' })
  })

  it('markDeployed records the promotion id and finish time and clears the prior', () => {
    const entered = enterPromotion(defaultStatus('US-0001', 's'), 'P0001', 't1')
    expect(markDeployed(entered, 'P0001', 'done')).toEqual({
      ...defaultStatus('US-0001', 's'),
      value: 'deployed',
      promotionId: 'P0001',
      updatedAt: 'done',
    })
  })
})

describe('createStageStatusService', () => {
  it('sets in_promotion then deployed in the destination stage', async () => {
    const { storage, service, project, uat, a, b, promote } = await setup()
    const promotion = await promote(uat.id, [a.id, b.id])
    await service.enterPromotion(promotion)
    expect((await storage.storyStageStatuses.forProject(project.id)).map((s) => [s.storyId, s.value])).toEqual([
      [a.id, 'in_promotion'],
      [b.id, 'in_promotion'],
    ])
    await service.markDeployed(promotion, '2025-02-01T00:00:00.000Z')
    expect(await storage.storyStageStatuses.forProject(project.id)).toEqual([
      { ...deployedIn(a.id, uat.id), updatedAt: '2025-02-01T00:00:00.000Z' },
      { ...deployedIn(b.id, uat.id), updatedAt: '2025-02-01T00:00:00.000Z' },
    ])
    const board = await service.board(project.id)
    expect(board?.[1].cards.map((c) => c.story.id)).toEqual([a.id, b.id])
  })

  it('restores the prior value on failure or cancel', async () => {
    const { storage, service, project, uat, a, b, promote } = await setup()
    await storage.storyStageStatuses.set(project.id, deployedIn(b.id, uat.id, 'P0000'))
    const promotion = await promote(uat.id, [a.id, b.id])
    await service.enterPromotion(promotion)
    await service.restorePrior(promotion)
    const statuses = await storage.storyStageStatuses.forProject(project.id)
    expect(statuses.map((s) => [s.storyId, s.value, s.promotionId, s.priorValue])).toEqual([
      [a.id, 'not_present', null, null],
      [b.id, 'deployed', 'P0000', null],
    ])
  })

  it('shows the destination stage as awaiting approval while the promotion waits (Req 7.5)', async () => {
    const { storage, service, project, uat, a, promote } = await setup()
    const promotion = await promote(uat.id, [a.id])
    await service.enterPromotion(promotion)
    await storage.pipelineRuns.create({
      promotionId: promotion.id,
      projectId: project.id,
      sourceStageId: promotion.sourceStageId,
      destStageId: promotion.destStageId,
      storyIds: [a.id],
      branch: promotion.branch,
    })
    await storage.promotions.setState(project.id, promotion.id, 'awaiting_confirmation')
    const cell = async () => (await service.board(project.id))?.[0].cards[0].byStage[1]

    expect(await cell()).toMatchObject({ value: 'in_promotion', display: 'in_promotion' })

    const request = await storage.approvals.create({
      kind: 'promotion',
      binding: {
        deploymentId: 'D1',
        selectionHash: 'h',
        validationId: 'V1',
        targetEnvironmentId: 'env-uat',
        targetLabel: 'UAT',
        testLevel: 'RunLocalTests',
        promotion: { projectId: project.id, promotionId: promotion.id, branchCommit: 'abc123' },
      },
      bindingHash: 'b'.repeat(64),
      clientIdentity: null,
      agentJobId: null,
      requestedAt: '2025-01-01T00:00:00.000Z',
      expiresAt: '2025-01-02T00:00:00.000Z',
    })
    expect(await cell()).toMatchObject({ value: 'in_promotion', display: 'awaiting_approval' })

    await storage.approvals.transition(request.id, ['pending'], 'expired')
    expect(await cell()).toMatchObject({ value: 'in_promotion', display: 'in_promotion' })
  })

  it('stageDisplayValue marks only in_promotion statuses of waiting promotions', () => {
    const entered = enterPromotion(defaultStatus('US-0001', 's'), 'P0001', 't1')
    expect(stageDisplayValue(entered, new Set(['P0001']))).toBe('awaiting_approval')
    expect(stageDisplayValue(entered, new Set(['P0002']))).toBe('in_promotion')
    expect(stageDisplayValue(deployedIn('US-0001', 's', 'P0001'), new Set(['P0001']))).toBe('deployed')
  })

  it('returns no board for a project without a pipeline', async () => {
    const { storage, service } = await setup()
    const other = await storage.projects.create({
      mode: 'cli',
      label: 'Other',
      root: '/work/other',
      defaultPackageDir: 'force-app',
    })
    expect(await service.board(other.id)).toBeNull()
  })
})
