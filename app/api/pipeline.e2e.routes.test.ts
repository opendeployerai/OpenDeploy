/**
 * Pipeline end-to-end route test (task 19.1) against the seeded sample Git project: real temporary
 * repositories and a local bare Remote, the SampleOrgGateway with a controllable clock, and the real
 * deployment service and Job_Monitor (ticked as the clock advances). Everything runs through the route
 * handlers. Git's global and system config are isolated through a temp HOME, GIT_CONFIG_GLOBAL, and
 * GIT_CONFIG_NOSYSTEM. The tests share one project and run in order.
 *
 * Flow: story + commit -> promote to `int` -> a second, conflicting story is blocked, resolved in a second
 * checkout, retried, and completed -> promote to `uat` -> promote to `main` with the typed label ->
 * back-promote a story into a lower stage -> worktree cleanup and `pruneAtStartup`.
 */

import { execFileSync } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { resetConfigForTests } from '@/lib/config'
import { createJobMonitor } from '@/lib/deployments/job-monitor'
import { runGit } from '@/lib/git/runner'
import { seedSampleGit } from '@/lib/pipeline/sample'
import { createWorktreeManager, promotionWorktreeDir } from '@/lib/pipeline/worktree'
import { setOrgGatewayForTests } from '@/lib/salesforce'
import { SAMPLE_RUN_DURATION_MS, SampleOrgGateway } from '@/lib/salesforce/sample-gateway'
import { getStorage, resetStorageForTests, setStorageForTests } from '@/lib/storage'
import { MemoryStorage } from '@/lib/storage/memory'

import * as storiesRoute from './projects/[id]/stories/route'
import * as commitRoute from './projects/[id]/stories/[sid]/commit/route'
import * as promotionsRoute from './projects/[id]/promotions/route'
import * as validateRoute from './projects/[id]/promotions/[pid]/validate/route'
import * as syncRoute from './projects/[id]/promotions/[pid]/sync/route'
import * as confirmRoute from './projects/[id]/promotions/[pid]/confirm/route'
import * as retryRoute from './projects/[id]/promotions/[pid]/retry/route'
import * as backRoute from './projects/[id]/back-promotions/route'
import * as runRoute from './projects/[id]/runs/[rid]/route'

const BASE_URL = 'http://127.0.0.1:3000'
const ENV_KEYS = ['HOME', 'USERPROFILE', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'OPENDEPLOY_ORG_SOURCE', 'OPENDEPLOY_DATA_DIR'] as const
const TIMEOUT = 300_000
const CLASSES = 'force-app/main/default/classes'
const META =
  '<?xml version="1.0" encoding="UTF-8"?>\n<ApexClass xmlns="http://soap.sforce.com/2006/04/metadata"><apiVersion>62.0</apiVersion><status>Active</status></ApexClass>\n'
const FINAL_OR_PAUSED = ['completed', 'awaiting_confirmation', 'failed', 'canceled', 'blocked_merge']
const savedEnv: Record<string, string | undefined> = {}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>
type Params = Record<string, string>
type Handler = (request: Request, context: { params: Promise<never> }) => Promise<Response>

let base: string
let dataDir: string
let remoteDir: string
let projectId: string
let root: string
let stageIds: string[] = []
/** The Production_Stage's index in the sample pipeline (Dev, QA, UAT, Hotfix, Production; R15.1). */
const PROD = 4
let clockMs: number
let gateway: SampleOrgGateway

// Story ids and promotion branches are kept between the ordered tests.
let storyA = '' // US-0004: dev1 -> int -> uat -> main
let storyB = '' // US-0005: conflicts with storyA on the same class
let storyC = '' // US-0006: starts in uat, promoted to main, then back-promoted into int

async function call(handler: unknown, method: string, url: string, params: Params, body?: unknown) {
  const request = new Request(`${BASE_URL}${url}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const response = await (handler as Handler)(request, { params: Promise.resolve(params) as Promise<never> })
  return { status: response.status, body: (await response.json()) as Json }
}

const api = (sub: string) => `/api/projects/${projectId}${sub}`
const get = (handler: unknown, sub: string, extra: Params = {}) => call(handler, 'GET', api(sub), { id: projectId, ...extra })
const post = (handler: unknown, sub: string, body?: unknown, extra: Params = {}) =>
  call(handler, 'POST', api(sub), { id: projectId, ...extra }, body ?? {})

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

const monitor = () => createJobMonitor({ gateway: async () => gateway, now: () => clockMs, dataDir: () => dataDir })

/**
 * Advances the clock by one sample run, lets the Job_Monitor store the result, then syncs the promotion.
 * Repeats until the promotion completes or pauses (awaiting_confirmation, failed, canceled, blocked_merge).
 */
async function settle(pid: string) {
  for (let i = 0; i < 8; i += 1) {
    clockMs += SAMPLE_RUN_DURATION_MS
    await monitor().tick()
    const res = await post(syncRoute.POST, `/promotions/${pid}/sync`, {}, { pid })
    if (FINAL_OR_PAUSED.includes(res.body.promotion?.state)) return res
  }
  throw new Error(`Promotion ${pid} did not settle.`)
}

/** Writes a class and its metadata into the user's checkout. */
async function writeClass(name: string, content: string): Promise<void> {
  const dir = path.join(root, CLASSES)
  await mkdir(dir, { recursive: true })
  await writeFile(path.join(dir, `${name}.cls`), content)
  await writeFile(path.join(dir, `${name}.cls-meta.xml`), META)
}

/** Creates a story and commits one new class to its Feature_Branch; leaves the checkout on `main`. */
async function newStory(title: string, className: string, content: string, startStageId?: string): Promise<string> {
  const created = await post(storiesRoute.POST, '/stories', { title, ...(startStageId ? { startStageId } : {}) })
  expect(created.status).toBe(201)
  const id = created.body.story.id as string
  await writeClass(className, content)
  const committed = await post(
    commitRoute.POST,
    `/stories/${id}/commit`,
    { source: 'local', componentIds: [`ApexClass:${className}`], message: `Add ${className}` },
    { sid: id },
  )
  expect(committed.status).toBe(201)
  expect(committed.body.branch).toBe(`feature/${id}`)
  expect(committed.body.story.changeList).toEqual([`ApexClass:${className}`])
  await g(root, ['switch', 'main'])
  return id
}

/** Starts a forward promotion through the route. */
const start = (from: number, to: number, storyIds: string[]) =>
  post(promotionsRoute.POST, '/promotions', { sourceStageId: stageIds[from], destStageId: stageIds[to], storyIds })

const validate = (pid: string) => post(validateRoute.POST, `/promotions/${pid}/validate`, {}, { pid })

async function statusOf(storyId: string, stageIndex: number) {
  const rows = await getStorage().storyStageStatuses.forProject(projectId)
  return rows.find((r) => r.storyId === storyId && r.stageId === stageIds[stageIndex])
}

/** Moves a branch the way a user's own Git would; OpenDeployer's runner does not allow update-ref. */
function moveBranch(branch: string, sha: string): void {
  execFileSync('git', ['update-ref', `refs/heads/${branch}`, sha], { cwd: root, env: process.env })
}

async function remoteTip(branch: string): Promise<string> {
  return g(remoteDir, ['rev-parse', '--verify', `refs/heads/${branch}`])
}

async function localTip(branch: string): Promise<string> {
  return g(root, ['rev-parse', '--verify', `refs/heads/${branch}`])
}

beforeAll(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'od-pipeline-e2e-')))
  const home = path.join(base, 'home')
  await mkdir(home)
  const globalConfig = path.join(home, '.gitconfig')
  await writeFile(globalConfig, '# global config owned by the Local_User\n[core]\n\tautocrlf = false\n')
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key]
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.GIT_CONFIG_GLOBAL = globalConfig
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  process.env.OPENDEPLOY_ORG_SOURCE = 'sample'
  dataDir = path.join(base, 'data')
  process.env.OPENDEPLOY_DATA_DIR = dataDir
  resetConfigForTests()
  setStorageForTests(new MemoryStorage())
  const seeded = await seedSampleGit()
  if (seeded.status !== 'seeded') throw new Error(`The sample project was not seeded: ${JSON.stringify(seeded)}`)
  projectId = seeded.projectId
  root = (await getStorage().projects.get(projectId))!.root
  remoteDir = path.join(dataDir, 'sample-git', 'remote.git')
  stageIds = (await getStorage().pipelines.get(projectId))!.stages.map((s) => s.id)
  clockMs = Date.now()
  gateway = new SampleOrgGateway({ now: () => clockMs })
  setOrgGatewayForTests(gateway)
}, TIMEOUT)

afterAll(async () => {
  setOrgGatewayForTests(null)
  resetStorageForTests()
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  resetConfigForTests()
  await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

describe('pipeline end to end (sample mode)', () => {
  it('creates a story and commits a class to its Feature_Branch', async () => {
    storyA = await newStory('Pipeline flow A', 'PipeFlow', 'public class PipeFlow { /* story A */ }\n')
    expect(storyA).toBe('US-0004')
    expect(await g(root, ['log', '-1', '--format=%s', `feature/${storyA}`])).toMatch(/^US-0004/)
    expect(await g(root, ['branch', '--show-current'])).toBe('main')
  }, TIMEOUT)

  it('promotes the story to int: merge, validation, deploy, Environment_Branch merge, push', async () => {
    const intBefore = await localTip('int')
    const started = await start(0, 1, [storyA])
    expect(started.status).toBe(202)
    expect(started.body.promotion).toMatchObject({ id: 'P0001', state: 'merged', branch: 'promotion/P0001-int' })
    expect(started.body.push).toMatchObject({ status: 'pushed' })
    const worktree = promotionWorktreeDir(dataDir, projectId, 'P0001')
    expect(await exists(worktree)).toBe(true)
    expect(await remoteTip('promotion/P0001-int')).toBe(await localTip('promotion/P0001-int'))

    const validating = await validate('P0001')
    expect(validating.status).toBe(202)
    expect(validating.body.promotion.state).toBe('validating')
    // Nothing is deployed and the Environment_Branch is untouched until the deploy succeeds.
    expect((await post(syncRoute.POST, '/promotions/P0001/sync', {}, { pid: 'P0001' })).body.promotion.state).toBe('validating')
    expect(await localTip('int')).toBe(intBefore)

    const done = await settle('P0001')
    expect(done.status).toBe(200)
    expect(done.body.promotion.state).toBe('completed')
    expect(done.body.run).toMatchObject({ status: 'succeeded', validationResult: 'passed', envMergeResult: 'merged' })

    expect(await g(root, ['log', '--merges', '--format=%s', '-1', 'int'])).toBe('P0001 into int')
    expect(await g(root, ['diff', 'main', 'int', '--', `${CLASSES}/PipeFlow.cls`])).toContain('story A')
    expect(await remoteTip('int')).toBe(await localTip('int'))
    expect(await statusOf(storyA, 1)).toMatchObject({ value: 'deployed', promotionId: 'P0001' })

    // The worktree is removed on completion and the user's checkout never moved.
    expect(await exists(worktree)).toBe(false)
    expect(await g(root, ['branch', '--show-current'])).toBe('main')
    expect(await g(root, ['status', '--porcelain'])).toBe('')
  }, TIMEOUT)

  it('blocks a conflicting second story, then completes after a resolution and a retry', async () => {
    storyB = await newStory('Pipeline flow B', 'PipeFlow', 'public class PipeFlow { /* story B */ }\n')
    expect(storyB).toBe('US-0005')

    const started = await start(0, 1, [storyB])
    expect(started.status).toBe(409)
    expect(started.body.code).toBe('merge_conflict')
    expect(started.body.promotion).toMatchObject({ id: 'P0002', state: 'conflict', branch: 'promotion/P0002-int' })
    expect(started.body.run.status).toBe('blocked')
    expect(started.body.conflicts).toEqual([{ storyId: storyB, files: [`${CLASSES}/PipeFlow.cls`] }])
    const intBefore = await localTip('int')
    const worktree = promotionWorktreeDir(dataDir, projectId, 'P0002')
    expect(await exists(worktree)).toBe(true) // kept for the retry

    // The paused promotion holds the project's one active slot and cannot be validated or retried out of order.
    const other = await start(0, 1, [storyA])
    expect(other.status).toBe(409)
    expect(other.body.code).toBe('promotion_active')
    expect((await validate('P0002')).status).toBe(409)

    // Retrying before anything was resolved opens another blocked run.
    const stillBlocked = await post(retryRoute.POST, '/promotions/P0002/retry', {}, { pid: 'P0002' })
    expect(stillBlocked.status).toBe(409)
    expect(stillBlocked.body.code).toBe('merge_conflict')
    expect(stillBlocked.body.promotion.state).toBe('conflict')

    // Resolve on the Promotion_Branch in a second checkout, the way a user would.
    const second = path.join(base, 'second-checkout')
    await g(root, ['worktree', 'add', '--detach', '--', second, 'promotion/P0002-int'])
    const merge = await runGit({ args: ['merge', '--no-ff', '-m', 'Merge story B', `feature/${storyB}`], cwd: second, class: 'local' }, { allowedRoots: [base] })
    expect(merge.ok).toBe(false)
    await writeFile(path.join(second, CLASSES, 'PipeFlow.cls'), 'public class PipeFlow { /* A and B resolved */ }\n')
    await g(second, ['add', '--all'])
    await g(second, ['commit', `--message=Resolve ${storyB}`])
    const resolved = await g(second, ['rev-parse', 'HEAD'])
    await g(root, ['worktree', 'remove', '--', second])
    moveBranch('promotion/P0002-int', resolved)

    const retried = await post(retryRoute.POST, '/promotions/P0002/retry', {}, { pid: 'P0002' })
    expect(retried.status).toBe(202)
    expect(retried.body.promotion.state).toBe('validating')
    expect(retried.body.run.mergeResults).toEqual([{ storyId: storyB, result: 'already_contained' }])

    const done = await settle('P0002')
    expect(done.body.promotion.state).toBe('completed')
    expect(done.body.run).toMatchObject({ status: 'succeeded', envMergeResult: 'merged' })
    expect(await g(root, ['diff', `feature/${storyA}`, 'int', '--', `${CLASSES}/PipeFlow.cls`])).toContain('A and B resolved')
    expect(await localTip('int')).not.toBe(intBefore)
    expect(await remoteTip('int')).toBe(await localTip('int'))
    expect(await statusOf(storyB, 1)).toMatchObject({ value: 'deployed', promotionId: 'P0002' })
    expect(await exists(worktree)).toBe(false)
    expect(await g(root, ['status', '--porcelain'])).toBe('')
  }, TIMEOUT)

  it('keeps the run history: one run per attempt, each readable through the run route', async () => {
    const list = await get(promotionsRoute.GET, '/promotions')
    expect(list.status).toBe(200)
    expect(list.body.promotions.map((p: Json) => [p.id, p.state])).toEqual(
      expect.arrayContaining([
        ['P0001', 'completed'],
        ['P0002', 'completed'],
      ]),
    )

    const runs = await getStorage().pipelineRuns.listForPromotion(projectId, 'P0002')
    expect(runs.map((r) => r.status)).toEqual(['succeeded', 'blocked', 'blocked'])
    const oldest = runs[runs.length - 1]
    const blocked = await get(runRoute.GET, `/runs/${oldest.id}`, { rid: oldest.id })
    expect(blocked.status).toBe(200)
    expect(blocked.body.run.mergeResults).toEqual([{ storyId: storyB, result: 'conflict' }])
    expect(blocked.body.logs.length).toBeGreaterThan(0)
    const latest = await get(runRoute.GET, `/runs/${runs[0].id}`, { rid: runs[0].id })
    expect(latest.body.run).toMatchObject({ status: 'succeeded', envMergeResult: 'merged', validationResult: 'passed' })
    expect(latest.body.run.deploymentId).toBeTruthy()
  }, TIMEOUT)

  it('promotes to uat one stage at a time', async () => {
    // The story must be promoted from its current stage; skipping a stage is refused.
    const skipped = await start(0, 2, [storyA])
    expect(skipped.status).toBe(400)
    expect(skipped.body.code).toBe('story_not_in_source')

    const started = await start(1, 2, [storyA])
    expect(started.status).toBe(202)
    expect(started.body.promotion).toMatchObject({ id: 'P0003', branch: 'promotion/P0003-uat' })
    expect((await validate('P0003')).status).toBe(202)
    const done = await settle('P0003')
    expect(done.body.promotion.state).toBe('completed')
    expect(await g(root, ['log', '--merges', '--format=%s', '-1', 'uat'])).toBe('P0003 into uat')
    expect(await statusOf(storyA, 2)).toMatchObject({ value: 'deployed', promotionId: 'P0003' })
  }, TIMEOUT)

  it('promotes to main only after the typed destination label matches', async () => {
    storyC = await newStory('Back-promotion story', 'BackFlow', 'public class BackFlow {}\n', stageIds[2])
    expect(storyC).toBe('US-0006')
    const mainBefore = await localTip('main')

    const started = await start(2, PROD, [storyA, storyC])
    expect(started.status).toBe(202)
    expect(started.body.promotion).toMatchObject({ id: 'P0004', branch: 'promotion/P0004-main' })
    expect((await validate('P0004')).status).toBe(202)

    const waiting = await settle('P0004')
    expect(waiting.body.promotion.state).toBe('awaiting_confirmation')
    expect(await localTip('main')).toBe(mainBefore)

    const wrong = await post(confirmRoute.POST, '/promotions/P0004/confirm', { typedLabel: 'production' }, { pid: 'P0004' })
    expect(wrong.status).toBe(400)
    expect(wrong.body.code).toBe('confirmation_mismatch')
    expect((await getStorage().promotions.get(projectId, 'P0004'))?.state).toBe('awaiting_confirmation')
    expect(await localTip('main')).toBe(mainBefore)

    const right = await post(confirmRoute.POST, '/promotions/P0004/confirm', { typedLabel: 'Production' }, { pid: 'P0004' })
    expect(right.status).toBe(202)
    expect(right.body.promotion.state).toBe('deploying')

    const done = await settle('P0004')
    expect(done.body.promotion.state).toBe('completed')
    expect(done.body.run).toMatchObject({ status: 'succeeded', envMergeResult: 'merged' })

    // `main` is the user's checked-out branch: merged in place, the checkout stayed on it and is clean.
    expect(await g(root, ['log', '--merges', '--format=%s', '-1', 'main'])).toBe('P0004 into main')
    expect(await g(root, ['branch', '--show-current'])).toBe('main')
    expect(await g(root, ['status', '--porcelain'])).toBe('')
    expect(await readFile(path.join(root, CLASSES, 'BackFlow.cls'), 'utf8')).toContain('BackFlow')
    expect(await remoteTip('main')).toBe(await localTip('main'))
    expect(await statusOf(storyA, PROD)).toMatchObject({ value: 'deployed' })
    expect(await statusOf(storyC, PROD)).toMatchObject({ value: 'deployed' })
  }, TIMEOUT)

  it('back-promotes a story missing in a lower stage and keeps its current stage', async () => {
    const offered = await get(backRoute.GET, `/back-promotions?destStageId=${stageIds[1]}`)
    expect(offered.status).toBe(200)
    expect(offered.body.stories.map((s: Json) => s.id)).toEqual([storyC])

    const started = await post(backRoute.POST, '/back-promotions', { destStageId: stageIds[1], storyIds: [storyC] })
    expect(started.status).toBe(202)
    expect(started.body.promotion).toMatchObject({ id: 'P0005', isBackPromotion: true, branch: 'promotion/P0005-int' })
    expect((await validate('P0005')).status).toBe(202)
    const done = await settle('P0005')
    expect(done.body.promotion.state).toBe('completed')

    expect(await statusOf(storyC, 1)).toMatchObject({ value: 'deployed', promotionId: 'P0005' })
    expect(await g(root, ['log', '--format=%s', '-1', 'int', '--', `${CLASSES}/BackFlow.cls`])).not.toBe('')
    // The current stage stays the highest present stage, and the story is no longer offered for int.
    const rows = await getStorage().storyStageStatuses.forProject(projectId)
    expect(rows.find((r) => r.storyId === storyC && r.stageId === stageIds[PROD])).toMatchObject({ value: 'deployed' })
    const after = await get(backRoute.GET, `/back-promotions?destStageId=${stageIds[1]}`)
    expect(after.body.stories).toEqual([])
    const again = await post(backRoute.POST, '/back-promotions', { destStageId: stageIds[1], storyIds: [storyC] })
    expect(again.status).toBe(400)
    expect(again.body.code).toBe('story_already_present')
  }, TIMEOUT)

  it('leaves no promotion worktrees behind and prunes a crashed run at startup', async () => {
    for (const pid of ['P0001', 'P0002', 'P0003', 'P0004', 'P0005']) {
      expect(await exists(promotionWorktreeDir(dataDir, projectId, pid))).toBe(false)
    }
    expect(await getStorage().promotions.listActive()).toEqual([])

    // A crashed run: a worktree on disk for a promotion that the storage does not know.
    const crashed = promotionWorktreeDir(dataDir, projectId, 'P0099')
    await mkdir(path.dirname(crashed), { recursive: true })
    await g(root, ['worktree', 'add', '-b', 'promotion/P0099-crashed', '--', crashed, 'main'])
    expect(await exists(crashed)).toBe(true)

    await createWorktreeManager().pruneAtStartup()
    expect(await exists(crashed)).toBe(false)
    expect(await g(root, ['worktree', 'list', '--porcelain'])).not.toContain('P0099')
    expect(await g(root, ['branch', '--show-current'])).toBe('main')
  }, TIMEOUT)
})
