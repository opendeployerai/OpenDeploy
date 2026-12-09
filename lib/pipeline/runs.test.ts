import { describe, expect, it } from 'vitest'
import { MemoryStorage } from '../storage/memory'
import { createRunRecorder, deriveRunStatus, PIPELINE_RUN_STATUSES, RunRecorderError } from './runs'
import type { PipelineRunStatus } from './types'

const START = Date.parse('2025-01-01T00:00:00.000Z')

async function setup() {
  let tick = 0
  let idCounter = 0
  // Each timestamp is one second after the previous one.
  const now = () => new Date(START + 1000 * tick++)
  const storage = new MemoryStorage({ now, newId: () => `id-${++idCounter}` })
  const recorder = createRunRecorder({ storage: () => storage, now })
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
      { environmentId: 'env-int', envBranch: 'int' },
      { environmentId: 'env-uat', envBranch: 'uat' },
    ],
  })
  const promotion = await storage.promotions.create({
    projectId: project.id,
    sourceStageId: pipeline.stages[0].id,
    destStageId: pipeline.stages[1].id,
    storyIds: ['US-0001', 'US-0002'],
    isBackPromotion: false,
    destEnvBranch: 'uat',
  })
  return { storage, recorder, project, pipeline, promotion }
}

async function createDeployment(storage: MemoryStorage) {
  const env = (label: string) =>
    storage.environments.create({
      label,
      username: `${label}@example.com`,
      mode: 'cli',
      alias: label,
      orgType: 'sandbox',
      instanceUrl: `https://${label}.my.salesforce.com`,
    })
  const [source, target] = [await env('int'), await env('uat')]
  return storage.deployments.create({
    mode: 'cli',
    name: 'Promotion P0001',
    sourceEnvId: source.id,
    targetEnvId: target.id,
    sourceUsername: source.username,
    targetUsername: target.username,
    sourceLabel: source.label,
    targetLabel: target.label,
    targetOrgType: target.orgType,
    selectionHash: 'hash-empty',
  })
}

describe('run recorder', () => {
  it('supports the five run statuses (Req 15.2)', () => {
    expect(PIPELINE_RUN_STATUSES).toEqual(['running', 'blocked', 'failed', 'succeeded', 'canceled'])
  })

  it('creates a running run from the promotion with a start log line (Req 15.1)', async () => {
    const { recorder, project, promotion } = await setup()
    const run = await recorder.start(promotion)
    expect(run).toMatchObject({
      promotionId: promotion.id,
      projectId: project.id,
      sourceStageId: promotion.sourceStageId,
      destStageId: promotion.destStageId,
      storyIds: ['US-0001', 'US-0002'],
      branch: 'promotion/P0001-uat',
      status: 'running',
      finishedAt: null,
    })
    expect(run.startedAt).toMatch(/^2025-01-01T/)
    const detail = await recorder.detail(project.id, run.id)
    expect(detail?.logs.map((l) => l.step)).toEqual(['start'])
  })

  it('records merges, deployment, validation, env merge, and step logs (Req 15.3, 15.5)', async () => {
    const { storage, recorder, project, promotion } = await setup()
    const deployment = await createDeployment(storage)
    const run = await recorder.start(promotion)

    await recorder.recordMerge(run.id, { storyId: 'US-0001', result: 'conflict' })
    // A later result for the same story replaces the earlier one.
    await recorder.recordMerge(run.id, { storyId: 'US-0001', result: 'merged' })
    await recorder.recordMerge(run.id, { storyId: 'US-0002', result: 'already_contained' })
    await recorder.recordValidation(run.id, 'passed')
    await recorder.recordDeployment(run.id, deployment.id)
    await recorder.recordEnvMerge(run.id, 'merged')
    await recorder.log(run.id, 'push', 'info', 'fatal: https://user:ghp_secret@example.com/repo.git')

    const detail = await recorder.detail(project.id, run.id)
    expect(detail?.run).toMatchObject({
      mergeResults: [
        { storyId: 'US-0001', result: 'merged' },
        { storyId: 'US-0002', result: 'already_contained' },
      ],
      validationResult: 'passed',
      deploymentId: deployment.id,
      envMergeResult: 'merged',
      status: 'running',
    })
    expect(detail?.deployment).toEqual({ id: deployment.id, status: 'draft' })
    expect(detail?.logs.map((l) => [l.step, l.level])).toEqual([
      ['start', 'info'],
      ['merge feature/US-0001', 'error'],
      ['merge feature/US-0001', 'info'],
      ['merge feature/US-0002', 'info'],
      ['validate', 'info'],
      ['deploy', 'info'],
      ['merge env', 'info'],
      ['push', 'info'],
    ])
    // Storage redacts every line before writing it.
    expect(detail?.logs.at(-1)?.message).not.toContain('ghp_secret')
  })

  it('marks the promotion completed when a run succeeds (Req 15.4)', async () => {
    const { storage, recorder, project, promotion } = await setup()
    const run = await recorder.start(promotion)
    const finished = await recorder.finish(run.id, 'succeeded')
    expect(finished.status).toBe('succeeded')
    expect(finished.finishedAt).not.toBeNull()
    expect((await storage.promotions.get(project.id, promotion.id))?.state).toBe('completed')
  })

  it('leaves the promotion state alone when a run does not succeed', async () => {
    const { storage, recorder, project, promotion } = await setup()
    for (const status of ['failed', 'blocked', 'canceled'] as const) {
      const run = await recorder.start(promotion)
      await recorder.finish(run.id, status)
    }
    expect((await storage.promotions.get(project.id, promotion.id))?.state).toBe('created')
  })

  it('reports each promotion with its latest run status and keeps finished runs (Req 15.4, 15.6)', async () => {
    const { recorder, project, promotion } = await setup()
    expect(await recorder.listPromotions(project.id)).toEqual([
      expect.objectContaining({ id: promotion.id, latestRunId: null, latestRunStatus: null, runCount: 0 }),
    ])

    const first = await recorder.start(promotion)
    await recorder.finish(first.id, 'failed', 'Deployment failed.')
    // Retry opens a new run; the failed one stays in the history.
    const retry = await recorder.start(promotion)
    expect(retry.id).not.toBe(first.id)

    let [listed] = await recorder.listPromotions(project.id)
    expect(listed).toMatchObject({ latestRunId: retry.id, latestRunStatus: 'running', runCount: 2 })

    await recorder.finish(retry.id, 'succeeded')
    ;[listed] = await recorder.listPromotions(project.id)
    expect(listed).toMatchObject({ state: 'completed', latestRunStatus: 'succeeded', runCount: 2 })

    const history = await recorder.history(project.id, promotion.id)
    expect(history.map((r) => [r.id, r.status])).toEqual([
      [retry.id, 'succeeded'],
      [first.id, 'failed'],
    ])
    const firstDetail = await recorder.detail(project.id, first.id)
    expect(firstDetail?.logs.at(-1)).toMatchObject({ step: 'finish', level: 'error', message: 'Deployment failed.' })
  })

  it('refuses to change a finished run or an unknown run', async () => {
    const { recorder, promotion } = await setup()
    const run = await recorder.start(promotion)
    await recorder.finish(run.id, 'canceled')
    await expect(recorder.recordValidation(run.id, 'failed')).rejects.toMatchObject({ reason: 'run_finished' })
    await expect(recorder.finish(run.id, 'succeeded')).rejects.toMatchObject({ reason: 'run_finished' })
    await expect(recorder.recordEnvMerge('missing', 'merged')).rejects.toBeInstanceOf(RunRecorderError)
  })

  it('derives awaiting_approval while a pending request is bound to the promotion (Req 7.5)', async () => {
    const { storage, recorder, project, promotion } = await setup()
    const deployment = await createDeployment(storage)
    const run = await recorder.start(promotion)
    await recorder.recordDeployment(run.id, deployment.id)
    await storage.promotions.setState(project.id, promotion.id, 'awaiting_confirmation')

    // No request yet: the stored status.
    expect((await recorder.detail(project.id, run.id))?.run.status).toBe('running')

    const request = await storage.approvals.create({
      kind: 'promotion',
      binding: {
        deploymentId: deployment.id,
        selectionHash: 'hash-empty',
        validationId: 'V1',
        targetEnvironmentId: deployment.targetEnvId,
        targetLabel: deployment.targetLabel,
        testLevel: 'RunLocalTests',
        promotion: { projectId: project.id, promotionId: promotion.id, branchCommit: 'abc123' },
      },
      bindingHash: 'a'.repeat(64),
      clientIdentity: { name: 'agent', version: '1' },
      agentJobId: null,
      requestedAt: '2025-01-01T00:00:00.000Z',
      expiresAt: '2025-01-02T00:00:00.000Z',
    })
    expect((await recorder.detail(project.id, run.id))?.run.status).toBe('awaiting_approval')
    const [listed] = await recorder.listPromotions(project.id)
    expect(listed.latestRunStatus).toBe('awaiting_approval')
    // The stored status is unchanged.
    expect((await storage.pipelineRuns.get(run.id))?.status).toBe('running')

    await storage.approvals.transition(request.id, ['pending'], 'rejected')
    expect((await recorder.detail(project.id, run.id))?.run.status).toBe('running')
  })

  it('derives the run status only for running or blocked runs awaiting confirmation (Req 7.5)', () => {
    const pending = [{ status: 'pending' as const, binding: { promotion: { projectId: 'p', promotionId: 'P1' } } }]
    const run = (status: PipelineRunStatus) => ({ status, projectId: 'p', promotionId: 'P1' })
    const waiting = { state: 'awaiting_confirmation' as const }
    expect(deriveRunStatus(run('running'), waiting, pending)).toBe('awaiting_approval')
    expect(deriveRunStatus(run('blocked'), waiting, pending)).toBe('awaiting_approval')
    expect(deriveRunStatus(run('failed'), waiting, pending)).toBe('failed')
    expect(deriveRunStatus(run('running'), { state: 'deploying' }, pending)).toBe('running')
    expect(deriveRunStatus(run('running'), waiting, [])).toBe('running')
    expect(deriveRunStatus({ ...run('running'), promotionId: 'P2' }, waiting, pending)).toBe('running')
    expect(deriveRunStatus(run('running'), waiting, [{ ...pending[0], status: 'expired' }])).toBe('running')
  })

  it('returns no detail for a run of another project', async () => {
    const { storage, recorder, promotion } = await setup()
    const other = await storage.projects.create({
      mode: 'cli',
      label: 'Other',
      root: '/work/other',
      defaultPackageDir: 'force-app',
    })
    const run = await recorder.start(promotion)
    expect(await recorder.detail(other.id, run.id)).toBeNull()
    expect(await recorder.detail(promotion.projectId, 'missing')).toBeNull()
  })
})
