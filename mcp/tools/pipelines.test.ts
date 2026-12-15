import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { setGitRootsResolver } from '@/lib/git/runner'
import { createPipelineService } from '@/lib/pipeline/pipelines'
import type { PromotionRunner, StartPromotionInput } from '@/lib/pipeline/promotion-runner'
import { createRunRecorder } from '@/lib/pipeline/runs'
import type { Pipeline, PipelineRun, Promotion } from '@/lib/pipeline/types'
import { createInProcessProjectLock } from '@/lib/projects/lock'
import { createProjectRegistry } from '@/lib/projects/registry'
import type { LocalProject } from '@/lib/projects/types'
import type { AuthorizedOrg } from '@/lib/salesforce/gateway'
import { MemoryStorage } from '@/lib/storage/memory'
import type { Environment, OrgType } from '@/lib/storage/types'
import type { AgentAccessLevel } from '../access/levels'
import { createBindingCapture } from '../approvals/binding'
import { createApprovalService } from '../approvals/service'
import { createAgentJobService, type AgentJobService } from '../jobs/service'
import { type DispatchDeps, type DispatchExtra, dispatch, type ToolCallResult } from '../pipeline'
import { createSessionLimiter } from '../rate-limit'
import type { McpServices } from '../services'
import type { AnyToolDefinition, ElicitationPort } from '../tool'
import { TOOL_CATALOG } from './index'
import { createPipelineTools, promotionRef } from './pipelines'

const START = Date.parse('2026-03-01T12:00:00Z')
const HEAD = 'a'.repeat(40)
const CLIENT = { name: 'test-client', version: '1.0.0' }
const noElicit: ElicitationPort = { supported: false, request: () => Promise.reject(new Error('no elicitation')) }
const gitAvailable = spawnSync('git', ['--version']).status === 0

const tools = createPipelineTools({ pollMs: 1 })
const tool = (name: string): AnyToolDefinition => tools.find((t) => t.name === name)!

let storage: MemoryStorage
let clock: number
let extra: DispatchExtra
let deps: DispatchDeps
let jobs: AgentJobService
let runner: FakeRunner
let root: string
let dataDir: string
let project: LocalProject
let pipeline: Pipeline
let envs: Record<'Dev' | 'QA' | 'Prod', Environment>

type JobOut = {
  jobId: string
  kind: string
  status: string
  nextAction: string
  promotionId: string | null
  promotionRef: string | null
  destination: { environment: string | null; production: boolean }
  source: { environment: string | null } | null
  productionStage: boolean
  approval: { id: string; status: string } | null
}

function value<T>(result: ToolCallResult): T {
  expect(result.isError, JSON.stringify(result.structuredContent)).toBeUndefined()
  return result.structuredContent as T
}

function errorOf(result: ToolCallResult) {
  expect(result.isError).toBe(true)
  return result.structuredContent as { errorCode: string; message: string; nextAction: string; details?: Record<string, unknown> }
}

async function until<T>(read: () => Promise<T>, done: (v: T) => boolean): Promise<T> {
  for (let i = 0; i < 400; i += 1) {
    const v = await read()
    if (done(v)) return v
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('condition not reached')
}

/**
 * A PromotionRunner that moves the stored promotion through the runner's
 * states without Git: start -> merged (or conflict), validate -> validating
 * with a validated `promotion` deployment, sync -> awaiting_confirmation for
 * the Production_Stage or deploying -> completed otherwise.
 */
class FakeRunner implements PromotionRunner {
  calls: string[] = []
  conflict: { storyId: string; files: string[] } | null = null
  /** While false, sync leaves a validating promotion where it is. */
  validationDone = true

  private async run(p: Promotion): Promise<PipelineRun> {
    const [latest] = await storage.pipelineRuns.listForPromotion(p.projectId, p.id)
    return latest
  }

  private async finish(p: Promotion, status: PipelineRun['status']) {
    const run = await this.run(p)
    await storage.pipelineRuns.update(run.id, { status, finishedAt: new Date(clock).toISOString() })
  }

  async start(input: StartPromotionInput) {
    this.calls.push('start')
    const dest = pipeline.stages.find((s) => s.id === input.destStageId)!
    let promotion = await storage.promotions.create({
      projectId: input.projectId,
      sourceStageId: input.sourceStageId,
      destStageId: dest.id,
      storyIds: input.storyIds,
      isBackPromotion: input.backPromotion === true,
      destEnvBranch: dest.envBranch,
    })
    const run = await createRunRecorder({ storage: () => storage }).start(promotion)
    if (this.conflict) {
      promotion = await storage.promotions.setState(input.projectId, promotion.id, 'conflict')
      const blocked = await storage.pipelineRuns.update(run.id, {
        status: 'blocked',
        finishedAt: new Date(clock).toISOString(),
        mergeResults: [{ storyId: this.conflict.storyId, result: 'conflict' }],
      })
      return { ok: true as const, promotion, run: blocked, outcome: 'blocked' as const, conflicts: [this.conflict], push: null }
    }
    promotion = await storage.promotions.setState(input.projectId, promotion.id, 'merged')
    return { ok: true as const, promotion, run, outcome: 'merged' as const, conflicts: [], push: { status: 'no_remote' as const } }
  }

  async validate(projectId: string, promotionId: string) {
    this.calls.push('validate')
    const p = (await storage.promotions.get(projectId, promotionId))!
    const target = Object.values(envs).find((e) => e.id === pipeline.stages.find((s) => s.id === p.destStageId)!.environmentId)!
    const source = Object.values(envs).find((e) => e.id === pipeline.stages.find((s) => s.id === p.sourceStageId)!.environmentId)!
    const d = await storage.deployments.create({
      mode: 'sample',
      name: `Promotion ${p.id}`,
      sourceEnvId: source.id,
      targetEnvId: target.id,
      sourceUsername: source.username,
      targetUsername: target.username,
      sourceLabel: source.label,
      targetLabel: target.label,
      targetOrgType: target.orgType,
      selectionHash: 'hash-1',
    })
    await storage.deployments.queue(d.id)
    await storage.deployments.startValidation(d.id, { testLevel: 'RunLocalTests', selectionHash: 'hash-1' })
    await storage.deployments.recordJob(d.id, 'validation', '0AfVALIDATION')
    await storage.deployments.finishValidation(d.id, {
      status: 'succeeded',
      finishedAt: new Date(clock).toISOString(),
      quickDeployEligible: true,
      errors: [],
      testFailures: [],
    })
    const run = await this.run(p)
    await storage.pipelineRuns.update(run.id, { deploymentId: d.id })
    const promotion = await storage.promotions.setState(projectId, promotionId, 'validating', { deploymentId: d.id })
    return { ok: true as const, promotion, run: (await this.run(promotion))! }
  }

  async sync(projectId: string, promotionId: string) {
    this.calls.push('sync')
    let p = (await storage.promotions.get(projectId, promotionId))!
    if (p.state === 'validating' && this.validationDone) {
      const production = pipeline.stages.at(-1)!.id === p.destStageId
      p = await storage.promotions.setState(projectId, promotionId, production ? 'awaiting_confirmation' : 'deploying')
    } else if (p.state === 'deploying') {
      p = await storage.promotions.setState(projectId, promotionId, 'completed')
      await this.finish(p, 'succeeded')
    }
    return { ok: true as const, promotion: p, run: await this.run(p) }
  }

  async confirm(projectId: string, promotionId: string) {
    this.calls.push('confirm')
    const p = await storage.promotions.setState(projectId, promotionId, 'deploying')
    return { ok: true as const, promotion: p, run: await this.run(p) }
  }

  async cancel(projectId: string, promotionId: string) {
    this.calls.push('cancel')
    const p = await storage.promotions.setState(projectId, promotionId, 'canceled')
    await this.finish(p, 'canceled')
    return { ok: true as const, promotion: p, run: await this.run(p) }
  }

  async failRun(projectId: string, promotionId: string) {
    this.calls.push('failRun')
    const p = await storage.promotions.setState(projectId, promotionId, 'failed')
    await this.finish(p, 'failed')
    return { ok: true as const, promotion: p, run: await this.run(p) }
  }

  async retry(projectId: string, promotionId: string) {
    this.calls.push('retry')
    let p = (await storage.promotions.get(projectId, promotionId))!
    const run = await createRunRecorder({ storage: () => storage }).start(p)
    p = await storage.promotions.setState(projectId, promotionId, 'merged')
    return { ok: true as const, promotion: p, run, outcome: 'continued' as const, conflicts: [] }
  }

  async resumeAll() {}
}

async function addEnv(label: 'Dev' | 'QA' | 'Prod', orgType: OrgType, level: AgentAccessLevel): Promise<Environment> {
  const env = await storage.environments.create({
    username: `sample-${label.toLowerCase()}@opendeploy.sample`,
    alias: null,
    label,
    orgType,
    instanceUrl: null,
    mode: 'sample',
  })
  await storage.accessLevels.set('environment', env.id, level)
  return env
}

/** A story whose current stage is `stage` (deployed there), with one committed component. */
async function story(title: string, stageIndex: number): Promise<string> {
  const created = await storage.userStories.create({ projectId: project.id, title, startStageId: pipeline.stages[0].id })
  await storage.userStories.addChanges(project.id, created.id, [`ApexClass:${title.replace(/\W/g, '')}`])
  for (let i = 1; i <= stageIndex; i += 1) {
    await storage.storyStageStatuses.set(project.id, {
      storyId: created.id,
      stageId: pipeline.stages[i].id,
      value: 'deployed',
      promotionId: null,
      updatedAt: new Date(clock).toISOString(),
      priorValue: null,
      priorPromotionId: null,
    })
  }
  return created.id
}

function initRepo(dir: string): void {
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, stdio: 'ignore' })
  git('init', '-b', 'main')
  git('commit', '--allow-empty', '-m', 'init')
  git('branch', 'dev')
}

beforeEach(async () => {
  clock = START
  storage = new MemoryStorage({ now: () => new Date(clock) })
  await storage.agentSettings.set({ enabled: true })
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'opendeploy-mcp-pipeline-')))
  dataDir = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-mcp-pipeline-data-'))
  if (gitAvailable) initRepo(root)
  // The Git_Runner only runs inside registered roots.
  setGitRootsResolver(async () => [root])

  envs = {
    Dev: await addEnv('Dev', 'sandbox', 'full-with-approval'),
    QA: await addEnv('QA', 'sandbox', 'full-with-approval'),
    Prod: await addEnv('Prod', 'production', 'full-with-approval'),
  }
  project = await storage.projects.create({ mode: 'sample', label: 'App', root, defaultPackageDir: 'force-app' })
  await storage.projects.setVersionControl(project.id, true)
  await storage.accessLevels.set('project', project.id, 'full-with-approval')
  pipeline = await storage.pipelines.save({
    projectId: project.id,
    mainBranch: 'main',
    stages: [
      { environmentId: envs.Dev.id, envBranch: 'dev' },
      { environmentId: envs.QA.id, envBranch: 'qa' },
      { environmentId: envs.Prod.id, envBranch: 'main' },
    ],
  })

  const orgs: AuthorizedOrg[] = Object.values(envs).map((env) => ({
    username: env.username,
    alias: null,
    orgId: null,
    instanceUrl: null,
    isSandbox: env.orgType !== 'production',
    isScratch: false,
    connectedStatus: 'Connected',
    isDevHub: false,
    isExpired: false,
    expirationDate: null,
  }))
  runner = new FakeRunner()
  const approvals = createApprovalService({
    storage: () => storage,
    now: () => clock,
    capture: createBindingCapture({
      getDeployment: (id) => storage.deployments.get(id),
      currentSelectionHash: async (id) => {
        const d = await storage.deployments.get(id)
        return d ? { ok: true, hash: d.selectionHash } : { ok: false, reason: 'not_found', message: 'gone' }
      },
      getPromotion: (projectId, id) => storage.promotions.get(projectId, id),
      readPromotionHead: async () => HEAD,
    }),
    runner: {
      startDeployment: () => Promise.reject(new Error('not used')),
      confirmPromotion: (projectId, promotionId) => runner.confirm(projectId, promotionId),
      failRun: (projectId, promotionId) => runner.failRun(projectId, promotionId),
    },
  })
  jobs = createAgentJobService({
    storage: () => storage,
    mode: () => 'sample',
    now: () => clock,
    // A short start window keeps the tests fast; the run keeps going in the background.
    setTimeout: (cb) => setTimeout(cb, 50),
    stderr: () => {},
    cancelPromotion: (projectId, promotionId) => runner.cancel(projectId, promotionId),
  })
  const services = {
    storage,
    projects: createProjectRegistry({ storage: () => storage, mode: () => 'sample', dataDir: () => dataDir }),
    pipelines: createPipelineService({ storage: () => storage, lock: () => createInProcessProjectLock(), listOrgs: async () => orgs }),
    promotions: runner,
    runs: createRunRecorder({ storage: () => storage }),
    approvals,
    jobs,
  } as unknown as McpServices

  extra = {
    session: {
      id: 'session-1',
      transport: 'stdio',
      client: CLIENT,
      capabilities: undefined,
      limiter: createSessionLimiter({ now: () => clock }),
      elicit: noElicit,
    },
  }
  deps = {
    storage: () => storage,
    mode: () => 'sample',
    now: () => clock,
    services: () => services,
    serviceAvailable: () => true,
    settingsAddress: () => 'http://127.0.0.1:3000/settings/agent',
    outputCheck: 'throw',
    stderr: () => {},
  }
})

afterEach(async () => {
  for (const job of jobs.local.list()) jobs.local.abort(job.id)
  await Promise.all(jobs.local.list().map((job) => job.settled))
  setGitRootsResolver(null)
  await rm(root, { recursive: true, force: true })
  await rm(dataDir, { recursive: true, force: true })
})

describe('catalog', () => {
  it('registers the seven pipeline tools with needs pipeline and the catalog annotations', () => {
    const names = ['list_pipelines', 'get_pipeline', 'list_missing_stories', 'promote_user_stories', 'back_promote_user_stories', 'retry_promotion', 'get_promotion']
    for (const name of names) {
      const registered = TOOL_CATALOG.find((t) => t.name === name)
      expect(registered, name).toBeDefined()
      expect(registered!.needs).toEqual(['pipeline'])
    }
    for (const name of ['promote_user_stories', 'back_promote_user_stories', 'retry_promotion']) {
      expect(tool(name).annotations).toEqual({ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true })
      expect(tool(name).category).toBe('org-nonprod-write')
    }
    for (const name of ['list_pipelines', 'get_pipeline', 'list_missing_stories', 'get_promotion']) {
      expect(tool(name).annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false })
    }
  })
})

describe('get_pipeline and list_pipelines', () => {
  it('returns the stages in order with labels, branches, runnability, and each story status', async () => {
    const inQa = await story('Invoice', 1)
    const inDev = await story('Billing', 0)
    type Out = {
      stages: Array<{ id: string; position: number; environment: string | null; envBranch: string; production: boolean; runnable: boolean; notRunnableReason: string | null }>
      items: Array<{ id: string; currentStageId: string; statuses: Array<{ stageId: string; status: string; present: boolean }> }>
    }
    const out = value<Out>(await dispatch(tool('get_pipeline'), { project: 'App' }, extra, deps))
    expect(out.stages.map((s) => [s.position, s.environment, s.envBranch, s.production])).toEqual([
      [1, 'Dev', 'dev', false],
      [2, 'QA', 'qa', false],
      [3, 'Prod', 'main', true],
    ])
    if (gitAvailable) {
      // `qa` was never created, so only that stage cannot run.
      expect(out.stages.map((s) => [s.runnable, s.notRunnableReason])).toEqual([
        [true, null],
        [false, 'branch_missing'],
        [true, null],
      ])
    }
    const [dev, qa, prod] = pipeline.stages
    expect(out.items.map((s) => s.id)).toEqual([inQa, inDev].sort())
    const qaStory = out.items.find((s) => s.id === inQa)!
    expect(qaStory.currentStageId).toBe(qa.id)
    expect(qaStory.statuses).toEqual([
      { stageId: dev.id, status: 'not_present', present: true },
      { stageId: qa.id, status: 'deployed', present: true },
      { stageId: prod.id, status: 'not_present', present: false },
    ])
    expect(out.items.find((s) => s.id === inDev)!.currentStageId).toBe(dev.id)
  })

  it('leaves out the label of an Environment at `off` and lists accessible pipelines', async () => {
    await storage.accessLevels.set('environment', envs.QA.id, 'off')
    const out = value<{ pipelines: Array<{ project: string; stages: Array<{ environment: string | null }> }> }>(
      await dispatch(tool('list_pipelines'), {}, extra, deps),
    )
    expect(out.pipelines).toHaveLength(1)
    expect(out.pipelines[0].stages.map((s) => s.environment)).toEqual(['Dev', null, 'Prod'])
  })
})

describe('promote_user_stories', () => {
  it('starts a promotion to a non-production stage as an Agent_Job and records the agent as its origin', async () => {
    const id = await story('Invoice', 0)
    runner.validationDone = false
    const out = value<JobOut>(await dispatch(tool('promote_user_stories'), { project: 'App', stories: [id], destination: 'QA' }, extra, deps))
    expect(out).toMatchObject({ kind: 'promotion', status: 'running', productionStage: false, approval: null })
    expect(out.source?.environment).toBe('Dev')
    expect(out.destination.environment).toBe('QA')
    expect(out.promotionId).toBe('P0001')
    expect(out.promotionRef).toBe(promotionRef(project.id, 'P0001'))
    expect(out.nextAction).toContain('wait_for_job')

    runner.validationDone = true
    const done = await until(() => jobs.view(out.jobId), (job) => job?.status === 'succeeded')
    expect(done?.promotionId).toBe('P0001')
    expect(runner.calls).toContain('validate')
    expect(await storage.approvals.list({})).toHaveLength(0)

    const promotion = value<{ state: string; startedBy: unknown; promotionRef: string; run: { status: string } }>(
      await dispatch(tool('get_promotion'), { project: 'App', promotionId: 'P0001' }, extra, deps),
    )
    expect(promotion).toMatchObject({ state: 'completed', run: { status: 'succeeded' }, startedBy: { kind: 'agent', client: CLIENT.name } })
    expect(promotion.promotionRef).toBe(out.promotionRef)
  })

  it('into the Production_Stage at full-with-approval creates an Approval_Request at awaiting_confirmation', async () => {
    const id = await story('Invoice', 1)
    const out = value<JobOut>(await dispatch(tool('promote_user_stories'), { project: 'App', stories: [id], destination: 'Prod' }, extra, deps))
    expect(out.productionStage).toBe(true)

    const job = await until(() => jobs.view(out.jobId), (j) => j?.status === 'awaiting_approval')
    expect(job?.approvalId).toBeTruthy()
    expect(job?.nextAction).toContain('approve in OpenDeployer')
    const [request] = await storage.approvals.list({ status: ['pending'] })
    expect(request).toMatchObject({
      kind: 'promotion',
      agentJobId: out.jobId,
      clientIdentity: CLIENT,
      binding: { targetLabel: 'Prod', promotion: { projectId: project.id, promotionId: 'P0001', branchCommit: HEAD } },
    })
    expect((await storage.promotions.get(project.id, 'P0001'))?.state).toBe('awaiting_confirmation')
    expect(runner.calls).not.toContain('confirm')

    const promotion = value<{ run: { status: string }; approval: { id: string; status: string } | null; nextAction: string }>(
      await dispatch(tool('get_promotion'), { project: 'App', promotionId: 'P0001' }, extra, deps),
    )
    expect(promotion.run.status).toBe('awaiting_approval')
    expect(promotion.approval).toMatchObject({ id: request.id, status: 'pending' })
    expect(promotion.nextAction).toContain(request.id)
  })

  it('refuses a Production_Stage promotion below full-with-approval without starting anything', async () => {
    const id = await story('Invoice', 1)
    await storage.accessLevels.set('environment', envs.Prod.id, 'non-production')
    const error = errorOf(await dispatch(tool('promote_user_stories'), { project: 'App', stories: [id], destination: 'main' }, extra, deps))
    expect(error.errorCode).toBe('permission_denied')
    expect(error.message).toContain('Prod')
    expect(runner.calls).toEqual([])
  })

  it('reports a Feature_Branch conflict as merge_conflict with files, stories, and retry_promotion, then retries', async () => {
    const id = await story('Invoice', 0)
    runner.conflict = { storyId: id, files: ['force-app/main/default/classes/Invoice.cls'] }
    const error = errorOf(await dispatch(tool('promote_user_stories'), { project: 'App', stories: [id], destination: 'qa' }, extra, deps))
    expect(error.errorCode).toBe('merge_conflict')
    expect(error.details).toMatchObject({ files: ['force-app/main/default/classes/Invoice.cls'], stories: [id], promotionId: 'P0001' })
    expect(error.nextAction).toContain('retry_promotion')

    runner.conflict = null
    const retried = value<JobOut>(await dispatch(tool('retry_promotion'), { project: 'App', promotionId: 'P0001' }, extra, deps))
    expect(retried.promotionId).toBe('P0001')
    await until(() => jobs.view(retried.jobId), (job) => job?.status === 'succeeded')
    expect(runner.calls.filter((c) => c === 'retry')).toHaveLength(1)
  })
})

describe('not_available', () => {
  it('answers every pipeline tool with not_available when the pipeline area is off', async () => {
    const off = { ...deps, serviceAvailable: (area: string) => area !== 'pipeline' }
    const calls: Array<[string, Record<string, unknown>]> = [
      ['list_pipelines', {}],
      ['get_pipeline', { project: 'App' }],
      ['list_missing_stories', { project: 'App', stage: 'QA' }],
      ['promote_user_stories', { project: 'App', stories: ['US-0001'], destination: 'QA' }],
      ['back_promote_user_stories', { project: 'App', stories: ['US-0001'], destination: 'Dev' }],
      ['retry_promotion', { project: 'App', promotionId: 'P0001' }],
      ['get_promotion', { project: 'App', promotionId: 'P0001' }],
    ]
    for (const [name, args] of calls) {
      expect(errorOf(await dispatch(tool(name), args, extra, off)).errorCode, name).toBe('not_available')
    }
    expect(runner.calls).toEqual([])
  })
})
