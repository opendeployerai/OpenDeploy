/**
 * Integration tests for validation, deploy and the Environment_Branch merge in
 * lib/pipeline/promotion-runner.ts (task 12.8): temporary repositories with
 * isolated Git config and a local identity, MemoryStorage, SampleOrgGateway, a
 * temp Data_Directory, and the real deployment service and Job_Monitor with a
 * manual clock.
 */

import { access, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createDeploymentService } from '@/lib/deployments/service'
import { createJobMonitor } from '@/lib/deployments/job-monitor'
import { createOrgRegistry } from '@/lib/environments/registry'
import { gitRootsFor, runGit, setGitRootsResolver } from '@/lib/git/runner'
import { createInProcessProjectLock, type ProjectLock } from '@/lib/projects/lock'
import { createProjectRegistry } from '@/lib/projects/registry'
import type { LocalProject } from '@/lib/projects/types'
import { setOrgGatewayForTests, type JobInput } from '@/lib/salesforce'
import { SAMPLE_RUN_DURATION_MS, SampleOrgGateway } from '@/lib/salesforce/sample-gateway'
import { resetStorageForTests, setStorageForTests } from '@/lib/storage'
import { MemoryStorage } from '@/lib/storage/memory'
import { createPipelineService } from './pipelines'
import { createPromotionRunner, isLegalTransition, type PromotionRunner } from './promotion-runner'
import type { Pipeline } from './types'
import { createWorktreeManager, promotionWorktreeDir } from './worktree'

const ENV_KEYS = ['HOME', 'USERPROFILE', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'] as const
const savedEnv: Record<string, string | undefined> = {}

const CLASS_REL = 'force-app/main/default/classes/A.cls'

/** Records the files each job's source folder held when the job started. */
class RecordingGateway extends SampleOrgGateway {
  starts: { kind: 'deploy' | 'validate'; input: JobInput; files: Map<string, string> }[] = []
  quickDeploys = 0

  override async startDeploy(input: JobInput) {
    this.starts.push({ kind: 'deploy', input, files: await filesUnder(input.sourceDir) })
    return super.startDeploy(input)
  }

  override async startValidation(input: JobInput) {
    this.starts.push({ kind: 'validate', input, files: await filesUnder(input.sourceDir) })
    return super.startValidation(input)
  }

  override async quickDeploy(input: { targetOrg: string; validationJobId: string }) {
    this.quickDeploys += 1
    return super.quickDeploy(input)
  }
}

async function filesUnder(dir: string): Promise<Map<string, string>> {
  const result = new Map<string, string>()
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const absolute = path.join(entry.parentPath, entry.name)
    result.set(path.relative(dir, absolute).split(path.sep).join('/'), await readFile(absolute, 'utf8'))
  }
  return result
}

let base: string
let dataDir: string
let counter = 0
let clockMs: number
let storage: MemoryStorage
let lock: ProjectLock
let gateway: RecordingGateway
let runner: PromotionRunner

const now = () => new Date(clockMs)

async function g(cwd: string, args: string[]): Promise<string> {
  const res = await runGit({ args, cwd, class: 'local' }, { allowedRoots: [base] })
  if (!res.ok) throw new Error(`git ${args.join(' ')} failed: ${res.error.message}`)
  return res.stdout.trim()
}

async function exists(p: string): Promise<boolean> {
  return access(p).then(
    () => true,
    () => false,
  )
}

const monitor = () =>
  createJobMonitor({ storage: () => storage, gateway: async () => gateway, now: () => clockMs, dataDir: () => dataDir })

/** Advances the clock by one full sample run and lets the Job_Monitor store the result. */
async function finishJobs(): Promise<void> {
  clockMs += SAMPLE_RUN_DURATION_MS
  await monitor().tick()
}

type Setup = { project: LocalProject; pipeline: Pipeline }

/** A VC project on `main` with branches `dev`, `qa`; pipeline dev -> qa -> prod (`main`), and the user on `main`. */
async function newSetup(): Promise<Setup> {
  const root = path.join(base, `project-${++counter}`)
  await mkdir(path.join(root, 'force-app', 'main', 'default', 'classes'), { recursive: true })
  await writeFile(path.join(root, 'sfdx-project.json'), '{"packageDirectories":[{"path":"force-app","default":true}]}')
  await writeFile(path.join(root, CLASS_REL), 'public class A {}\n')
  await writeFile(
    path.join(root, `${CLASS_REL}-meta.xml`),
    '<?xml version="1.0" encoding="UTF-8"?>\n<ApexClass xmlns="http://soap.sforce.com/2006/04/metadata"><apiVersion>62.0</apiVersion><status>Active</status></ApexClass>\n',
  )
  await g(root, ['init', '-b', 'main'])
  await g(root, ['config', '--local', 'user.name', 'Test User'])
  await g(root, ['config', '--local', 'user.email', 'test@example.com'])
  await g(root, ['add', '--all'])
  await g(root, ['commit', '--message=initial'])
  await g(root, ['branch', 'dev'])
  await g(root, ['branch', 'qa'])
  const project = await storage.projects.create({ mode: 'sample', label: `Project ${counter}`, root, defaultPackageDir: 'force-app' })
  await storage.projects.setVersionControl(project.id, true)

  const mkEnv = (name: string, orgType: 'sandbox' | 'production') =>
    storage.environments.create({
      username: `sample-${name}@opendeploy.sample`,
      alias: `sample-${name}`,
      label: name === 'prod' ? 'Production' : name.toUpperCase(),
      orgType,
      instanceUrl: null,
      mode: 'sample',
    })
  const [dev, qa, prod] = [await mkEnv('dev', 'sandbox'), await mkEnv('qa', 'sandbox'), await mkEnv('prod', 'production')]
  const pipeline = await storage.pipelines.save({
    projectId: project.id,
    mainBranch: 'main',
    stages: [
      { environmentId: dev.id, envBranch: 'dev' },
      { environmentId: qa.id, envBranch: 'qa' },
      { environmentId: prod.id, envBranch: 'main' },
    ],
  })
  return { project: { ...project, versionControl: true }, pipeline }
}

let tmpCounter = 0

/** Commits `content` to `A.cls` on `branch` through a throwaway worktree; the user's checkout is untouched. */
async function commitOn(root: string, branch: string, content: string, message: string): Promise<void> {
  const tmp = path.join(base, `tmp-${++tmpCounter}`)
  await g(root, ['worktree', 'add', '--', tmp, branch])
  await writeFile(path.join(tmp, CLASS_REL), content)
  await g(tmp, ['add', '--all'])
  await g(tmp, ['commit', `--message=${message}`])
  await g(root, ['worktree', 'remove', '--', tmp])
}

/** A story starting at `startIndex` whose Feature_Branch changes `A.cls`. */
async function newStory({ project, pipeline }: Setup, startIndex: number, content: string): Promise<string> {
  const story = await storage.userStories.create({
    projectId: project.id,
    title: 'Change A',
    startStageId: pipeline.stages[startIndex].id,
  })
  await g(project.root, ['branch', `feature/${story.id}`, 'main'])
  await commitOn(project.root, `feature/${story.id}`, content, `${story.id}: change A`)
  await storage.userStories.addChanges(project.id, story.id, ['ApexClass:A'])
  return story.id
}

const startInput = (s: Setup, from: number, to: number, storyIds: string[]) => ({
  projectId: s.project.id,
  sourceStageId: s.pipeline.stages[from].id,
  destStageId: s.pipeline.stages[to].id,
  storyIds,
})

async function startMerged(s: Setup, from: number, to: number, storyId: string) {
  const started = await runner.start(startInput(s, from, to, [storyId]))
  if (!started.ok || started.outcome !== 'merged') throw new Error(`start failed: ${JSON.stringify(started)}`)
  return started.promotion
}

async function stateOf(s: Setup, id = 'P0001') {
  return (await storage.promotions.get(s.project.id, id))?.state
}

async function statusIn(s: Setup, storyId: string, stageIndex: number) {
  const rows = await storage.storyStageStatuses.forProject(s.project.id)
  return rows.find((r) => r.storyId === storyId && r.stageId === s.pipeline.stages[stageIndex].id)
}

beforeAll(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'opendeploy-promotion-deploy-')))
  const home = path.join(base, 'home')
  await mkdir(home)
  const globalConfig = path.join(home, '.gitconfig')
  await writeFile(globalConfig, '[core]\n\tautocrlf = false\n')
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key]
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.GIT_CONFIG_GLOBAL = globalConfig
  process.env.GIT_CONFIG_NOSYSTEM = '1'
})

afterAll(async () => {
  setGitRootsResolver(null)
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

beforeEach(async () => {
  clockMs = Date.parse('2026-05-04T12:00:00.000Z')
  dataDir = path.join(base, `data-${++counter}`)
  await mkdir(dataDir)
  storage = new MemoryStorage({ now })
  setStorageForTests(storage)
  lock = createInProcessProjectLock()
  gateway = new RecordingGateway({ now: () => clockMs })
  setOrgGatewayForTests(gateway)
  setGitRootsResolver(() => gitRootsFor(storage, dataDir))

  const orgs = createOrgRegistry({ storage: () => storage, gateway: async () => gateway, mode: () => 'sample', now: () => clockMs })
  const projects = createProjectRegistry({ storage: () => storage, mode: () => 'sample', dataDir: () => dataDir })
  const service = createDeploymentService({
    storage: () => storage,
    gateway: async () => gateway,
    registry: () => orgs,
    mode: () => 'sample',
    now,
    dataDir: () => dataDir,
    projects: () => projects,
  })
  runner = createPromotionRunner({
    storage: () => storage,
    lock: () => lock,
    worktrees: () => createWorktreeManager({ storage: () => storage, dataDir: () => dataDir }),
    deployments: () => service,
    gateway: async () => gateway,
    pipelines: () =>
      createPipelineService({
        storage: () => storage,
        lock: () => lock,
        listOrgs: async () => (await orgs.listOrgs()).orgs,
      }),
  })
})

afterEach(() => {
  setOrgGatewayForTests(null)
  resetStorageForTests()
})

describe('PROMOTION_TRANSITIONS (12.8 edges)', () => {
  it('lets a paused promotion be canceled or failed, and reaches merging_env only from deployed', () => {
    for (const from of ['conflict', 'merged', 'validated', 'awaiting_confirmation'] as const) {
      expect(isLegalTransition(from, 'canceled')).toBe(true)
    }
    for (const from of ['merged', 'validated', 'awaiting_confirmation'] as const) {
      expect(isLegalTransition(from, 'failed')).toBe(true)
    }
    expect(isLegalTransition('deployed', 'merging_env')).toBe(true)
    for (const from of ['validating', 'validated', 'awaiting_confirmation', 'deploying', 'failed', 'canceled'] as const) {
      expect(isLegalTransition(from, 'merging_env')).toBe(false)
    }
  })
})

// Each test runs dozens of real Git commands, which is slow on Windows.
describe('validate, deploy and the Environment_Branch merge', { timeout: 90_000 }, () => {
  it('runs a non-production promotion to completed and merges the promotion into the Environment_Branch', async () => {
    const s = await newSetup()
    const story = await newStory(s, 0, 'public class A { /* from story */ }\n')
    const qaBefore = await g(s.project.root, ['rev-parse', 'qa'])
    const userBranch = await g(s.project.root, ['branch', '--show-current'])
    const promotion = await startMerged(s, 0, 1, story)
    const worktreeDir = promotionWorktreeDir(dataDir, s.project.id, promotion.id)

    const validating = await runner.validate(s.project.id, promotion.id)
    expect(validating).toMatchObject({ ok: true, promotion: { state: 'validating' } })
    if (!validating.ok) return
    const deploymentId = validating.promotion.deploymentId!
    const deployment = await storage.deployments.get(deploymentId)
    // R14.4: the selection is the union of the change lists, the target is the destination's Environment.
    expect(deployment).toMatchObject({
      source: { kind: 'promotion', projectId: s.project.id, promotionId: 'P0001' },
      targetLabel: 'QA',
      changes: [{ id: 'ApexClass:A' }],
    })

    // Still validating while the job runs; nothing is deployed and qa is unchanged.
    expect(await runner.sync(s.project.id, promotion.id)).toMatchObject({ ok: true, promotion: { state: 'validating' } })
    expect(await g(s.project.root, ['rev-parse', 'qa'])).toBe(qaBefore)

    await finishJobs()
    const deploying = await runner.sync(s.project.id, promotion.id)
    expect(deploying).toMatchObject({ ok: true, promotion: { state: 'deploying' }, run: { validationResult: 'passed' } })
    expect((await storage.deployments.get(deploymentId))?.status).toBe('running')

    // Both jobs ran from the worktree's files (the story's version), not the live checkout.
    expect(gateway.starts.map((start) => start.kind)).toEqual(['validate', 'deploy'])
    for (const start of gateway.starts) {
      expect(start.files.get('main/default/classes/A.cls')).toContain('from story')
      expect(path.relative(s.project.root, start.input.sourceDir).startsWith('..')).toBe(true)
    }
    expect(await readFile(path.join(s.project.root, CLASS_REL), 'utf8')).toBe('public class A {}\n')

    // The Environment_Branch is not touched until the deploy succeeded (R14.6).
    expect(await g(s.project.root, ['rev-parse', 'qa'])).toBe(qaBefore)
    await finishJobs()
    const done = await runner.sync(s.project.id, promotion.id)
    expect(done).toMatchObject({
      ok: true,
      promotion: { state: 'completed' },
      run: { status: 'succeeded', validationResult: 'passed', envMergeResult: 'merged', deploymentId },
    })

    // R14.6, R20.2: a --no-ff merge of the Promotion_Branch into qa.
    const merges = (await g(s.project.root, ['log', '--merges', '--format=%s', 'qa'])).split(/\r?\n/)
    expect(merges).toEqual(['P0001 into qa', `${story} into P0001`])
    expect(merges[0]).toBe('P0001 into qa')
    expect(await g(s.project.root, ['diff', qaBefore, 'qa', '--', CLASS_REL])).toContain('from story')
    expect(await g(s.project.root, ['rev-parse', 'qa'])).not.toBe(qaBefore)

    // R23.3: the story is deployed in the destination; the worktree is gone (14.13); the user's checkout never moved (R14.12).
    expect(await statusIn(s, story, 1)).toMatchObject({ value: 'deployed', promotionId: 'P0001' })
    expect(await exists(worktreeDir)).toBe(false)
    expect(await g(s.project.root, ['branch', '--show-current'])).toBe(userBranch)
    expect(await g(s.project.root, ['status', '--porcelain'])).toBe('')
    expect(await runner.sync(s.project.id, promotion.id)).toMatchObject({ ok: true, promotion: { state: 'completed' } })
  })

  it('waits for the typed label on a production destination, then quick-deploys and merges into the checked-out branch', async () => {
    const s = await newSetup()
    const story = await newStory(s, 1, 'public class A { /* to prod */ }\n')
    const mainBefore = await g(s.project.root, ['rev-parse', 'main'])
    const promotion = await startMerged(s, 1, 2, story)

    expect(await runner.validate(s.project.id, promotion.id)).toMatchObject({ ok: true, promotion: { state: 'validating' } })
    await finishJobs()
    const waiting = await runner.sync(s.project.id, promotion.id)
    expect(waiting).toMatchObject({ ok: true, promotion: { state: 'awaiting_confirmation' } })
    expect(gateway.starts.map((start) => start.kind)).toEqual(['validate'])
    expect(gateway.starts[0].input.testLevel).toBe('RunLocalTests')

    // A wrong label changes nothing (R14.5).
    expect(await runner.confirm(s.project.id, promotion.id, 'prod')).toMatchObject({ ok: false, reason: 'confirmation_mismatch' })
    expect(await stateOf(s)).toBe('awaiting_confirmation')
    expect(await g(s.project.root, ['rev-parse', 'main'])).toBe(mainBefore)

    const confirmed = await runner.confirm(s.project.id, promotion.id, 'Production')
    expect(confirmed).toMatchObject({ ok: true, promotion: { state: 'deploying' } })
    expect(gateway.quickDeploys).toBe(1)
    expect(gateway.starts.map((start) => start.kind)).toEqual(['validate']) // quick deploy starts no new package job

    await finishJobs()
    expect(await runner.sync(s.project.id, promotion.id)).toMatchObject({
      ok: true,
      promotion: { state: 'completed' },
      run: { status: 'succeeded', envMergeResult: 'merged' },
    })

    // `main` is the user's checked-out branch: it was merged in place, and the checkout stayed on it.
    expect(await g(s.project.root, ['branch', '--show-current'])).toBe('main')
    expect(await g(s.project.root, ['rev-parse', 'main'])).not.toBe(mainBefore)
    expect(await readFile(path.join(s.project.root, CLASS_REL), 'utf8')).toContain('to prod')
    expect(await g(s.project.root, ['status', '--porcelain'])).toBe('')
    expect(await g(s.project.root, ['log', '--merges', '--format=%s', '-1', 'main'])).toBe('P0001 into main')
  })

  it('failRun ends a promotion awaiting confirmation with a failed run and leaves the deployment queued', async () => {
    const s = await newSetup()
    const story = await newStory(s, 1, 'public class A { /* rejected */ }\n')
    const mainBefore = await g(s.project.root, ['rev-parse', 'main'])
    const promotion = await startMerged(s, 1, 2, story)
    const validating = await runner.validate(s.project.id, promotion.id)
    await finishJobs()
    expect(await runner.sync(s.project.id, promotion.id)).toMatchObject({ promotion: { state: 'awaiting_confirmation' } })
    const deploymentId = validating.ok ? validating.promotion.deploymentId! : ''

    const failed = await runner.failRun(s.project.id, promotion.id, 'rejected by the Local_User')
    expect(failed).toMatchObject({ ok: true, promotion: { state: 'failed' }, run: { status: 'failed' } })
    const logs = await storage.pipelineRuns.logs(failed.ok ? failed.run.id : '')
    expect(logs.some((line) => line.level === 'error' && line.message === 'rejected by the Local_User')).toBe(true)
    expect((await storage.deployments.get(deploymentId))?.status).toBe('queued')
    expect(await g(s.project.root, ['rev-parse', 'main'])).toBe(mainBefore)
    expect(await storage.promotions.listActive()).toEqual([])

    // Only a promotion waiting for confirmation can be failed this way.
    expect(await runner.failRun(s.project.id, promotion.id, 'again')).toMatchObject({ ok: false, reason: 'wrong_state' })
  })

  it('cancels mid-run: the Environment_Branch is unchanged, statuses are restored, the worktree is removed', async () => {
    const s = await newSetup()
    const story = await newStory(s, 0, 'public class A { /* canceled */ }\n')
    const qaBefore = await g(s.project.root, ['rev-parse', 'qa'])
    const promotion = await startMerged(s, 0, 1, story)
    const worktreeDir = promotionWorktreeDir(dataDir, s.project.id, promotion.id)

    await runner.validate(s.project.id, promotion.id)
    await finishJobs()
    expect(await runner.sync(s.project.id, promotion.id)).toMatchObject({ ok: true, promotion: { state: 'deploying' } })
    expect(await statusIn(s, story, 1)).toMatchObject({ value: 'in_promotion' })

    // Cancellation is a request; the promotion changes once the monitor stores the canceled job.
    expect(await runner.cancel(s.project.id, promotion.id)).toMatchObject({ ok: true, promotion: { state: 'deploying' } })
    clockMs += 5_000
    await monitor().tick()
    const canceled = await runner.sync(s.project.id, promotion.id)
    expect(canceled).toMatchObject({ ok: true, promotion: { state: 'canceled' }, run: { status: 'canceled' } })

    expect(await g(s.project.root, ['rev-parse', 'qa'])).toBe(qaBefore)
    expect(await statusIn(s, story, 1)).toMatchObject({ value: 'not_present' })
    expect(await exists(worktreeDir)).toBe(false)
    expect(await g(s.project.root, ['branch', '--show-current'])).toBe('main')
    // The slot is free again (R14.11).
    expect(await storage.promotions.listActive()).toEqual([])
  })

  it('cancels a paused promotion at once', async () => {
    const s = await newSetup()
    const story = await newStory(s, 0, 'public class A { /* paused */ }\n')
    const promotion = await startMerged(s, 0, 1, story)
    expect(await runner.cancel(s.project.id, promotion.id)).toMatchObject({
      ok: true,
      promotion: { state: 'canceled' },
      run: { status: 'canceled' },
    })
    expect(await statusIn(s, story, 1)).toMatchObject({ value: 'not_present' })
    expect(await runner.validate(s.project.id, promotion.id)).toMatchObject({ ok: false, reason: 'wrong_state' })
  })

  it('aborts an Environment_Branch conflict, keeps the deployed status, and sets blocked_merge', async () => {
    const s = await newSetup()
    const story = await newStory(s, 0, 'public class A { /* story side */ }\n')
    const promotion = await startMerged(s, 0, 1, story)

    // qa moves on after the promotion branched from it, editing the same line.
    await commitOn(s.project.root, 'qa', 'public class A { /* qa side */ }\n', 'qa edits A')
    const qaTip = await g(s.project.root, ['rev-parse', 'qa'])

    await runner.validate(s.project.id, promotion.id)
    await finishJobs()
    expect(await runner.sync(s.project.id, promotion.id)).toMatchObject({ ok: true, promotion: { state: 'deploying' } })
    await finishJobs()
    const blocked = await runner.sync(s.project.id, promotion.id)
    expect(blocked).toMatchObject({
      ok: true,
      promotion: { state: 'blocked_merge' },
      run: { status: 'blocked', envMergeResult: 'conflict' },
    })

    // R14.8: deployed, but qa is unchanged and the merge was aborted.
    expect(await g(s.project.root, ['rev-parse', 'qa'])).toBe(qaTip)
    expect(await statusIn(s, story, 1)).toMatchObject({ value: 'deployed' })
    const logs = await storage.pipelineRuns.logs(blocked.ok ? blocked.run.id : '')
    expect(logs.some((line) => line.message.includes('Environment_Branch was not updated'))).toBe(true)
    expect(await g(promotionWorktreeDir(dataDir, s.project.id, 'P0001'), ['status', '--porcelain'])).toBe('')
    expect(await g(s.project.root, ['branch', '--show-current'])).toBe('main')
    expect(await storage.promotions.listActive()).toEqual([])
  })
})
