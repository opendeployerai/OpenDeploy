import { describe, expect, it } from 'vitest'
import { LOG_LINES_MAX, LOG_MESSAGE_MAX } from '../pipeline/types'
import { StorageNotFoundError } from './errors'
import { MemoryStorage } from './memory'
import type { NewPromotion, OrgSourceMode } from './types'

async function setup() {
  const storage = new MemoryStorage()
  const newProject = (label: string, mode: OrgSourceMode = 'cli') =>
    storage.projects.create({ mode, label, root: `/work/${label}`, defaultPackageDir: 'force-app' })
  const project = await newProject('App')
  const pipeline = await storage.pipelines.save({
    projectId: project.id,
    mainBranch: 'main',
    stages: [
      { environmentId: 'env-int', envBranch: 'int' },
      { environmentId: 'env-uat', envBranch: 'uat' },
      { environmentId: 'env-prod', envBranch: 'main' },
    ],
  })
  const promotionInput = (projectId = project.id): NewPromotion => ({
    projectId,
    sourceStageId: pipeline.stages[0].id,
    destStageId: pipeline.stages[1].id,
    storyIds: ['US-0001'],
    isBackPromotion: false,
    destEnvBranch: 'uat',
  })
  return { storage, project, pipeline, newProject, promotionInput }
}

describe('MemoryStorage user stories', () => {
  it('allocates US ids per project with an empty change list', async () => {
    const { storage, project, pipeline, newProject } = await setup()
    const other = await newProject('Other')
    const start = pipeline.stages[0].id
    const a = await storage.userStories.create({ projectId: project.id, title: 'A', startStageId: start })
    const b = await storage.userStories.create({ projectId: project.id, title: 'B', startStageId: start })
    const c = await storage.userStories.create({ projectId: other.id, title: 'C', startStageId: start })
    expect([a.id, b.id, c.id]).toEqual(['US-0001', 'US-0002', 'US-0001'])
    expect(a.changeList).toEqual([])
    expect((await storage.userStories.list(project.id)).map((s) => s.id)).toEqual(['US-0001', 'US-0002'])
  })

  it('rejects titles outside 1 to 80 characters and unknown projects', async () => {
    const { storage, project } = await setup()
    for (const title of ['', 'x'.repeat(81)]) {
      await expect(
        storage.userStories.create({ projectId: project.id, title, startStageId: 's' }),
      ).rejects.toMatchObject({ constraint: 'story_title_length' })
    }
    await expect(
      storage.userStories.create({ projectId: 'nope', title: 'A', startStageId: 's' }),
    ).rejects.toMatchObject({ constraint: 'project_unknown' })
  })

  it('unions change lists without shrinking or duplicating', async () => {
    const { storage, project } = await setup()
    const story = await storage.userStories.create({ projectId: project.id, title: 'A', startStageId: 's' })
    await storage.userStories.addChanges(project.id, story.id, ['ApexClass:A', 'ApexClass:B'])
    const updated = await storage.userStories.addChanges(project.id, story.id, ['ApexClass:B', 'ApexClass:C'])
    expect(updated.changeList).toEqual(['ApexClass:A', 'ApexClass:B', 'ApexClass:C'])
    expect((await storage.userStories.get(project.id, story.id))?.changeList).toEqual(updated.changeList)
    await expect(storage.userStories.addChanges(project.id, 'US-9999', [])).rejects.toBeInstanceOf(
      StorageNotFoundError,
    )
  })
})

describe('MemoryStorage pipelines', () => {
  it('rejects duplicate environments, duplicate branches, and reserved prefixes', async () => {
    const { storage, project } = await setup()
    const save = (stages: { environmentId: string; envBranch: string }[]) =>
      storage.pipelines.save({ projectId: project.id, mainBranch: 'main', stages })
    await expect(
      save([{ environmentId: 'e1', envBranch: 'int' }, { environmentId: 'e1', envBranch: 'main' }]),
    ).rejects.toMatchObject({ constraint: 'pipeline_environment_duplicate' })
    await expect(
      save([{ environmentId: 'e1', envBranch: 'main' }, { environmentId: 'e2', envBranch: 'main' }]),
    ).rejects.toMatchObject({ constraint: 'pipeline_branch_duplicate' })
    await expect(
      save([{ environmentId: 'e1', envBranch: 'feature/x' }, { environmentId: 'e2', envBranch: 'main' }]),
    ).rejects.toMatchObject({ constraint: 'pipeline_branch_reserved' })
    // ASCII case is ignored, as SQLite's `like` CHECK does.
    await expect(
      save([{ environmentId: 'e1', envBranch: 'Promotion/x' }, { environmentId: 'e2', envBranch: 'main' }]),
    ).rejects.toMatchObject({ constraint: 'pipeline_branch_reserved' })
  })

  it('keeps the pipeline and stage ids on re-save, reorders, and sets auto-validate', async () => {
    const { storage, project, pipeline } = await setup()
    const resaved = await storage.pipelines.save({
      projectId: project.id,
      mainBranch: 'main',
      stages: [
        { environmentId: 'env-int', envBranch: 'int' },
        { environmentId: 'env-prod', envBranch: 'main' },
      ],
    })
    expect(resaved.id).toBe(pipeline.id)
    expect(resaved.stages.map((s) => s.id)).toEqual([pipeline.stages[0].id, pipeline.stages[2].id])

    const ids = resaved.stages.map((s) => s.id).reverse()
    const reordered = await storage.pipelines.reorder(pipeline.id, ids)
    expect(reordered.stages.map((s) => [s.id, s.position])).toEqual([[ids[0], 0], [ids[1], 1]])
    await expect(storage.pipelines.reorder(pipeline.id, [ids[0]])).rejects.toMatchObject({
      constraint: 'reorder_invalid',
    })

    await storage.pipelines.setAutoValidate(pipeline.id, true)
    await storage.pipelines.setAutoValidate(pipeline.id, true, ids[1])
    const read = await storage.pipelines.get(project.id)
    expect(read?.autoValidate).toBe(true)
    expect(read?.stages.map((s) => s.autoValidate)).toEqual([false, true])
  })
})

describe('MemoryStorage promotions', () => {
  it('allocates P ids, derives the branch, and allows one active promotion per project', async () => {
    const { storage, project, newProject, promotionInput } = await setup()
    const first = await storage.promotions.create(promotionInput())
    expect(first).toMatchObject({ id: 'P0001', branch: 'promotion/P0001-uat', state: 'created' })
    await expect(storage.promotions.create(promotionInput())).rejects.toMatchObject({
      constraint: 'promotion_active',
    })

    // Another project is independent.
    const other = await newProject('Other')
    expect((await storage.promotions.create(promotionInput(other.id))).id).toBe('P0001')

    await storage.promotions.setState(project.id, first.id, 'blocked_merge')
    const second = await storage.promotions.create(promotionInput())
    expect(second.id).toBe('P0002')
    // Reactivating the first while the second is active breaks the rule too.
    await expect(storage.promotions.setState(project.id, first.id, 'merging')).rejects.toMatchObject({
      constraint: 'promotion_active',
    })
    expect((await storage.promotions.listActive()).map((p) => [p.projectId, p.id])).toEqual([
      [other.id, 'P0001'],
      [project.id, 'P0002'],
    ])
  })

  it('keeps promotions and runs after a final status', async () => {
    const { storage, project, promotionInput } = await setup()
    const promotion = await storage.promotions.create(promotionInput())
    const run = await storage.pipelineRuns.create({
      promotionId: promotion.id,
      projectId: project.id,
      sourceStageId: promotion.sourceStageId,
      destStageId: promotion.destStageId,
      storyIds: promotion.storyIds,
      branch: promotion.branch,
    })
    await storage.pipelineRuns.update(run.id, { status: 'succeeded', finishedAt: '2025-01-01T00:00:00.000Z' })
    await storage.promotions.setState(project.id, promotion.id, 'completed')
    expect(await storage.promotions.get(project.id, promotion.id)).toMatchObject({ state: 'completed' })
    expect(await storage.pipelineRuns.get(run.id)).toMatchObject({ status: 'succeeded' })
  })

  it('rejects a deployment id that does not exist', async () => {
    const { storage, project, promotionInput } = await setup()
    const promotion = await storage.promotions.create(promotionInput())
    await expect(
      storage.promotions.setState(project.id, promotion.id, 'deploying', { deploymentId: 'missing' }),
    ).rejects.toMatchObject({ constraint: 'deployment_unknown' })
  })
})

describe('MemoryStorage story stage statuses', () => {
  it('upserts per story and stage', async () => {
    const { storage, project } = await setup()
    expect(await storage.storyStageStatuses.forProject(project.id)).toEqual([])
    const base = {
      storyId: 'US-0001',
      stageId: 's1',
      promotionId: null,
      updatedAt: null,
      priorValue: null,
      priorPromotionId: null,
    }
    await storage.storyStageStatuses.set(project.id, { ...base, value: 'in_promotion' })
    await storage.storyStageStatuses.set(project.id, {
      ...base,
      value: 'deployed',
      promotionId: 'P0001',
      updatedAt: '2025-01-01T00:00:00.000Z',
    })
    expect(await storage.storyStageStatuses.forProject(project.id)).toEqual([
      { ...base, value: 'deployed', promotionId: 'P0001', updatedAt: '2025-01-01T00:00:00.000Z' },
    ])
  })
})

describe('MemoryStorage pipeline runs', () => {
  async function runSetup() {
    const ctx = await setup()
    const promotion = await ctx.storage.promotions.create(ctx.promotionInput())
    const newRun = () =>
      ctx.storage.pipelineRuns.create({
        promotionId: promotion.id,
        projectId: ctx.project.id,
        sourceStageId: promotion.sourceStageId,
        destStageId: promotion.destStageId,
        storyIds: promotion.storyIds,
        branch: promotion.branch,
      })
    return { ...ctx, promotion, newRun }
  }

  it('creates a running run with empty results and reads back updates, latest first', async () => {
    const { storage, project, promotion, newRun, newProject, promotionInput } = await runSetup()
    const first = await newRun()
    expect(first).toMatchObject({
      status: 'running',
      mergeResults: [],
      deploymentId: null,
      validationResult: null,
      envMergeResult: null,
      finishedAt: null,
    })
    const updated = await storage.pipelineRuns.update(first.id, {
      status: 'blocked',
      mergeResults: [{ storyId: 'US-0001', result: 'conflict' }],
      validationResult: 'passed',
      envMergeResult: 'conflict',
    })
    expect(await storage.pipelineRuns.get(first.id)).toEqual(updated)
    const second = await newRun()
    expect(
      (await storage.pipelineRuns.listForPromotion(project.id, promotion.id)).map((r) => r.id),
    ).toEqual([second.id, first.id])
    // Promotion ids repeat across projects; another project's P0001 has no runs.
    const other = await newProject('Other')
    const otherPromotion = await storage.promotions.create(promotionInput(other.id))
    expect(otherPromotion.id).toBe(promotion.id)
    expect(await storage.pipelineRuns.listForPromotion(other.id, otherPromotion.id)).toEqual([])
    await expect(storage.pipelineRuns.update('missing', {})).rejects.toBeInstanceOf(StorageNotFoundError)
  })

  it('redacts and caps log messages and drops the oldest lines beyond the cap', async () => {
    const { storage, newRun } = await runSetup()
    const run = await newRun()
    const at = '2025-01-01T00:00:00.000Z'
    await storage.pipelineRuns.appendLog(run.id, {
      step: 'push',
      level: 'error',
      message: 'fatal: https://ada:ghp_secret@example.com/repo.git ' + 'x'.repeat(LOG_MESSAGE_MAX),
      at,
    })
    const [line] = await storage.pipelineRuns.logs(run.id)
    expect(line.message).not.toContain('ghp_secret')
    expect(line.message.startsWith('fatal: https://[redacted]@example.com')).toBe(true)
    expect(line.message.length).toBe(LOG_MESSAGE_MAX)

    for (let i = 0; i < LOG_LINES_MAX + 5; i++) {
      await storage.pipelineRuns.appendLog(run.id, { step: 'merge', level: 'info', message: `m${i}`, at })
    }
    const logs = await storage.pipelineRuns.logs(run.id)
    expect(logs).toHaveLength(LOG_LINES_MAX)
    expect(logs[0].message).toBe('m5')
    expect(logs[logs.length - 1]).toMatchObject({ message: `m${LOG_LINES_MAX + 4}`, seq: LOG_LINES_MAX + 6 })

    await expect(
      storage.pipelineRuns.appendLog('missing', { step: 's', level: 'info', message: 'm', at }),
    ).rejects.toMatchObject({ constraint: 'pipeline_run_unknown' })
  })
})

describe('MemoryStorage pipeline data and projects', () => {
  it('removes a project pipeline rows with the project', async () => {
    const { storage, project, promotionInput } = await setup()
    await storage.userStories.create({ projectId: project.id, title: 'A', startStageId: 's' })
    const promotion = await storage.promotions.create(promotionInput())
    const run = await storage.pipelineRuns.create({
      promotionId: promotion.id,
      projectId: project.id,
      sourceStageId: 'a',
      destStageId: 'b',
      storyIds: [],
      branch: promotion.branch,
    })
    await storage.pipelineRuns.appendLog(run.id, { step: 's', level: 'info', message: 'm', at: 'now' })
    await storage.storyStageStatuses.set(project.id, {
      storyId: 'US-0001',
      stageId: 's',
      value: 'deployed',
      promotionId: null,
      updatedAt: null,
      priorValue: null,
      priorPromotionId: null,
    })

    await storage.projects.remove(project.id)

    expect(await storage.userStories.list(project.id)).toEqual([])
    expect(await storage.pipelines.get(project.id)).toBeNull()
    expect(await storage.promotions.list(project.id)).toEqual([])
    expect(await storage.promotions.listActive()).toEqual([])
    expect(await storage.storyStageStatuses.forProject(project.id)).toEqual([])
    expect(await storage.pipelineRuns.get(run.id)).toBeNull()
    expect(await storage.pipelineRuns.logs(run.id)).toEqual([])
  })

  it('keeps sample-mode pipeline data out of cli project lists', async () => {
    const { storage, newProject } = await setup()
    const sample = await newProject('Sample', 'sample')
    await storage.userStories.create({ projectId: sample.id, title: 'A', startStageId: 's' })
    const cliProjects = await storage.projects.list({ mode: 'cli' })
    expect(cliProjects.map((p) => p.label)).toEqual(['App'])
    expect((await storage.projects.list({ mode: 'sample' })).map((p) => p.id)).toEqual([sample.id])
  })
})
