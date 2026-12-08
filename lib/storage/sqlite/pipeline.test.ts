// SqliteStorage pipeline namespaces on a temp file, mirroring
// ../memory.pipeline.test.ts. The shared contract suite (task 9.5) and the
// equivalence property (Property 28) cover both implementations together.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { LOG_LINES_MAX, LOG_MESSAGE_MAX } from '../../pipeline/types'
import { StorageNotFoundError } from '../errors'
import type { NewPromotion, OrgSourceMode } from '../types'
import { SqliteStorage } from './index'
import { openDatabase } from './migrate'

let dir: string
let dbPath: string
const opened: SqliteStorage[] = []

function makeStorage(options: { db?: ReturnType<typeof openDatabase> } = {}): SqliteStorage {
  let tick = 0
  let id = 0
  const clock = {
    now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)),
    newId: () => `id-${++id}`,
  }
  const storage = options.db
    ? new SqliteStorage({ db: options.db, ...clock })
    : new SqliteStorage({ path: dbPath, ...clock })
  opened.push(storage)
  return storage
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'opendeploy-pipeline-'))
  dbPath = join(dir, 'opendeploy.db')
})

afterEach(() => {
  for (const storage of opened.splice(0)) storage.close()
  rmSync(dir, { recursive: true, force: true })
})

async function setup(storage = makeStorage()) {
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
  const newRun = (promotion: { id: string; sourceStageId: string; destStageId: string; storyIds: string[]; branch: string }, projectId = project.id) =>
    storage.pipelineRuns.create({
      promotionId: promotion.id,
      projectId,
      sourceStageId: promotion.sourceStageId,
      destStageId: promotion.destStageId,
      storyIds: promotion.storyIds,
      branch: promotion.branch,
    })
  return { storage, project, pipeline, newProject, promotionInput, newRun }
}

describe('SqliteStorage user stories', () => {
  it('allocates US ids per project with an empty change list', async () => {
    const { storage, project, pipeline, newProject } = await setup()
    const other = await newProject('Other')
    const start = pipeline.stages[0].id
    const a = await storage.userStories.create({ projectId: project.id, title: 'A', startStageId: start })
    const b = await storage.userStories.create({ projectId: project.id, title: 'B', startStageId: start })
    const c = await storage.userStories.create({ projectId: other.id, title: 'C', startStageId: start })
    expect([a.id, b.id, c.id]).toEqual(['US-0001', 'US-0002', 'US-0001'])
    expect(a).toEqual({
      id: 'US-0001',
      projectId: project.id,
      title: 'A',
      startStageId: start,
      changeList: [],
      createdAt: a.createdAt,
    })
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

  it('unions change lists in order and records them in story_changes', async () => {
    const db = openDatabase(dbPath)
    try {
      const { storage, project } = await setup(makeStorage({ db }))
      const story = await storage.userStories.create({ projectId: project.id, title: 'A', startStageId: 's' })
      await storage.userStories.addChanges(project.id, story.id, ['ApexClass:A', 'ApexClass:B'])
      const updated = await storage.userStories.addChanges(project.id, story.id, ['ApexClass:B', 'ApexClass:C'])
      expect(updated.changeList).toEqual(['ApexClass:A', 'ApexClass:B', 'ApexClass:C'])
      expect((await storage.userStories.get(project.id, story.id))?.changeList).toEqual(updated.changeList)
      const recorded = db
        .prepare('SELECT component_id FROM story_changes WHERE project_id = ? AND story_id = ? ORDER BY component_id')
        .all(project.id, story.id)
        .map((row) => row.component_id)
      expect(recorded).toEqual(['ApexClass:A', 'ApexClass:B', 'ApexClass:C'])
      await expect(storage.userStories.addChanges(project.id, 'US-9999', [])).rejects.toBeInstanceOf(
        StorageNotFoundError,
      )
    } finally {
      for (const storage of opened.splice(0)) storage.close()
      db.close()
    }
  })
})

describe('SqliteStorage pipelines', () => {
  it('rejects duplicate environments, duplicate branches, and reserved prefixes', async () => {
    const { storage, project, pipeline } = await setup()
    const save = (stages: { environmentId: string; envBranch: string }[]) =>
      storage.pipelines.save({ projectId: project.id, mainBranch: 'main', stages })
    await expect(
      save([{ environmentId: 'e1', envBranch: 'int' }, { environmentId: 'e1', envBranch: 'main' }]),
    ).rejects.toMatchObject({ constraint: 'pipeline_environment_duplicate' })
    await expect(
      save([{ environmentId: 'e1', envBranch: 'main' }, { environmentId: 'e2', envBranch: 'main' }]),
    ).rejects.toMatchObject({ constraint: 'pipeline_branch_duplicate' })
    for (const envBranch of ['feature/x', 'Promotion/x']) {
      await expect(
        save([{ environmentId: 'e1', envBranch }, { environmentId: 'e2', envBranch: 'main' }]),
      ).rejects.toMatchObject({ constraint: 'pipeline_branch_reserved' })
    }
    await expect(save([{ environmentId: 'e1', envBranch: 'main' }])).resolves.toBeDefined()
    await expect(
      storage.pipelines.save({ projectId: 'nope', mainBranch: 'main', stages: [] }),
    ).rejects.toMatchObject({ constraint: 'project_unknown' })
    // A rejected save leaves nothing half-written.
    expect((await storage.pipelines.get(project.id))?.id).toBe(pipeline.id)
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
    await expect(storage.pipelines.reorder('missing', [])).rejects.toBeInstanceOf(StorageNotFoundError)

    await storage.pipelines.setAutoValidate(pipeline.id, true)
    await storage.pipelines.setAutoValidate(pipeline.id, true, ids[1])
    const read = await storage.pipelines.get(project.id)
    expect(read?.autoValidate).toBe(true)
    expect(read?.stages.map((s) => s.autoValidate)).toEqual([false, true])
    await expect(storage.pipelines.setAutoValidate(pipeline.id, true, 'missing')).rejects.toMatchObject({
      entity: 'pipeline_stage',
    })
  })
})

describe('SqliteStorage promotions', () => {
  it('allocates P ids, derives the branch, and allows one active promotion per project', async () => {
    const { storage, project, newProject, promotionInput } = await setup()
    const first = await storage.promotions.create(promotionInput())
    expect(first).toMatchObject({ id: 'P0001', branch: 'promotion/P0001-uat', state: 'created' })
    await expect(storage.promotions.create(promotionInput())).rejects.toMatchObject({
      constraint: 'promotion_active',
    })

    const other = await newProject('Other')
    expect((await storage.promotions.create(promotionInput(other.id))).id).toBe('P0001')

    await storage.promotions.setState(project.id, first.id, 'blocked_merge')
    const second = await storage.promotions.create(promotionInput())
    expect(second.id).toBe('P0002')
    await expect(storage.promotions.setState(project.id, first.id, 'merging')).rejects.toMatchObject({
      constraint: 'promotion_active',
    })
    expect((await storage.promotions.listActive()).map((p) => [p.projectId, p.id])).toEqual([
      [other.id, 'P0001'],
      [project.id, 'P0002'],
    ])
    // Lookups are project-scoped: both projects have a P0001.
    expect((await storage.promotions.get(other.id, 'P0001'))?.state).toBe('created')
    expect((await storage.promotions.get(project.id, 'P0001'))?.state).toBe('blocked_merge')
  })

  it('applies a patch, rejects unknown deployments and promotions, and keeps finished records', async () => {
    const { storage, project, promotionInput, newRun } = await setup()
    const promotion = await storage.promotions.create(promotionInput())
    await expect(
      storage.promotions.setState(project.id, promotion.id, 'deploying', { deploymentId: 'missing' }),
    ).rejects.toMatchObject({ constraint: 'deployment_unknown' })
    await expect(storage.promotions.setState(project.id, 'P9999', 'merging')).rejects.toBeInstanceOf(
      StorageNotFoundError,
    )
    const merged = await storage.promotions.setState(project.id, promotion.id, 'merged', {
      storyIds: ['US-0001', 'US-0002'],
      id: 'ignored',
    })
    expect(merged).toMatchObject({ id: promotion.id, state: 'merged', storyIds: ['US-0001', 'US-0002'] })

    const run = await newRun(promotion)
    await storage.pipelineRuns.update(run.id, { status: 'succeeded', finishedAt: '2025-01-01T00:00:00.000Z' })
    await storage.promotions.setState(project.id, promotion.id, 'completed')
    expect(await storage.promotions.get(project.id, promotion.id)).toMatchObject({ state: 'completed' })
    expect(await storage.pipelineRuns.get(run.id)).toMatchObject({ status: 'succeeded' })
  })
})

describe('SqliteStorage story stage statuses', () => {
  it('upserts per story and stage, sorted by story then stage', async () => {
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
    await storage.storyStageStatuses.set(project.id, { ...base, stageId: 's0', value: 'not_present' })
    expect(await storage.storyStageStatuses.forProject(project.id)).toEqual([
      { ...base, stageId: 's0', value: 'not_present' },
      { ...base, value: 'deployed', promotionId: 'P0001', updatedAt: '2025-01-01T00:00:00.000Z' },
    ])
    await expect(
      storage.storyStageStatuses.set('nope', { ...base, value: 'deployed' }),
    ).rejects.toMatchObject({ constraint: 'project_unknown' })
  })
})

describe('SqliteStorage pipeline runs', () => {
  it('creates a running run with empty results and reads back updates, latest first', async () => {
    const { storage, project, newProject, promotionInput, newRun } = await setup()
    const promotion = await storage.promotions.create(promotionInput())
    const first = await newRun(promotion)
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
    const second = await newRun(promotion)
    expect(
      (await storage.pipelineRuns.listForPromotion(project.id, promotion.id)).map((r) => r.id),
    ).toEqual([second.id, first.id])

    // Another project's P0001 has its own runs.
    const other = await newProject('Other')
    const otherPromotion = await storage.promotions.create(promotionInput(other.id))
    expect(otherPromotion.id).toBe(promotion.id)
    expect(await storage.pipelineRuns.listForPromotion(other.id, otherPromotion.id)).toEqual([])
    const otherRun = await newRun(otherPromotion, other.id)
    expect(
      (await storage.pipelineRuns.listForPromotion(other.id, otherPromotion.id)).map((r) => r.id),
    ).toEqual([otherRun.id])

    await expect(storage.pipelineRuns.update('missing', {})).rejects.toBeInstanceOf(StorageNotFoundError)
    await expect(storage.pipelineRuns.update(first.id, { deploymentId: 'missing' })).rejects.toMatchObject({
      constraint: 'deployment_unknown',
    })
  })

  it('redacts and caps log messages and drops the oldest lines beyond the cap', async () => {
    const { storage, promotionInput, newRun } = await setup()
    const run = await newRun(await storage.promotions.create(promotionInput()))
    const at = '2025-01-01T00:00:00.000Z'
    await storage.pipelineRuns.appendLog(run.id, {
      step: 'push',
      level: 'error',
      message: 'fatal: https://ada:ghp_secret@example.com/repo.git ' + 'x'.repeat(LOG_MESSAGE_MAX),
      at,
    })
    const [line] = await storage.pipelineRuns.logs(run.id)
    expect(line).toMatchObject({ runId: run.id, seq: 1, step: 'push', level: 'error', at })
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

describe('SqliteStorage pipeline data and projects', () => {
  async function seed(storage: SqliteStorage) {
    const ctx = await setup(storage)
    await storage.userStories.create({ projectId: ctx.project.id, title: 'A', startStageId: 's' })
    await storage.userStories.addChanges(ctx.project.id, 'US-0001', ['ApexClass:A'])
    const promotion = await storage.promotions.create(ctx.promotionInput())
    const run = await ctx.newRun(promotion)
    await storage.pipelineRuns.appendLog(run.id, { step: 's', level: 'info', message: 'm', at: 'now' })
    await storage.storyStageStatuses.set(ctx.project.id, {
      storyId: 'US-0001',
      stageId: 's',
      value: 'deployed',
      promotionId: null,
      updatedAt: null,
      priorValue: null,
      priorPromotionId: null,
    })
    return { ...ctx, run }
  }

  const tables = [
    'user_stories',
    'story_changes',
    'pipelines',
    'pipeline_stages',
    'promotions',
    'promotion_stories',
    'pipeline_runs',
    'pipeline_run_logs',
    'story_stage_status',
  ]

  async function expectRemoved(storage: SqliteStorage, projectId: string, runId: string) {
    expect(await storage.userStories.list(projectId)).toEqual([])
    expect(await storage.pipelines.get(projectId)).toBeNull()
    expect(await storage.promotions.list(projectId)).toEqual([])
    expect(await storage.promotions.listActive()).toEqual([])
    expect(await storage.storyStageStatuses.forProject(projectId)).toEqual([])
    expect(await storage.pipelineRuns.get(runId)).toBeNull()
    expect(await storage.pipelineRuns.logs(runId)).toEqual([])
  }

  it('removes a project pipeline rows with the project', async () => {
    const { storage, project, run } = await seed(makeStorage())
    await storage.projects.remove(project.id)
    await expectRemoved(storage, project.id, run.id)
  })

  it('removes pipeline rows explicitly when foreign keys are off', async () => {
    const db = openDatabase(dbPath)
    try {
      db.exec('PRAGMA foreign_keys = OFF')
      const storage = makeStorage({ db })
      const { project, run } = await seed(storage)
      await storage.projects.remove(project.id)
      await expectRemoved(storage, project.id, run.id)
      for (const table of tables) {
        expect(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()).toEqual({ n: 0 })
      }
    } finally {
      for (const storage of opened.splice(0)) storage.close()
      db.close()
    }
  })

  it('keeps pipeline data across a reopen of the database file', async () => {
    const first = makeStorage()
    const { project, pipeline, run } = await seed(first)
    first.close()
    const reopened = makeStorage()
    expect(await reopened.pipelines.get(project.id)).toEqual(pipeline)
    expect((await reopened.userStories.get(project.id, 'US-0001'))?.changeList).toEqual(['ApexClass:A'])
    expect((await reopened.pipelineRuns.logs(run.id)).map((l) => l.message)).toEqual(['m'])
    // Allocation continues from the stored rows.
    const next = await reopened.userStories.create({ projectId: project.id, title: 'B', startStageId: 's' })
    expect(next.id).toBe('US-0002')
  })
})
