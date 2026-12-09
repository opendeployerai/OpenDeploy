/**
 * Route tests for the story, pipeline, and promotion routes (task 17.4) against the sample Git project
 * (seeded by `seedSampleGit`: real temporary repositories and a local bare Remote) in sample mode with
 * MemoryStorage. Git's global and system config are isolated through a temp HOME, GIT_CONFIG_GLOBAL, and
 * GIT_CONFIG_NOSYSTEM. The tests share one seeded project and run in order.
 */

import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { resetConfigForTests } from '@/lib/config'
import { runGit } from '@/lib/git/runner'
import { seedSampleGit } from '@/lib/pipeline/sample'
import { getProjectLock } from '@/lib/projects/lock'
import { getStorage, resetStorageForTests, setStorageForTests } from '@/lib/storage'
import { MemoryStorage } from '@/lib/storage/memory'

import * as projectsRoute from './projects/route'
import * as storiesRoute from './projects/[id]/stories/route'
import * as commitRoute from './projects/[id]/stories/[sid]/commit/route'
import * as pipelineRoute from './projects/[id]/pipeline/route'
import * as branchesRoute from './projects/[id]/pipeline/branches/route'
import * as reorderRoute from './projects/[id]/pipeline/reorder/route'
import * as autoValidateRoute from './projects/[id]/pipeline/auto-validate/route'
import * as validateRoute from './projects/[id]/pipeline/validate/route'
import * as promotionsRoute from './projects/[id]/promotions/route'
import * as retryRoute from './projects/[id]/promotions/[pid]/retry/route'
import * as confirmRoute from './projects/[id]/promotions/[pid]/confirm/route'
import * as cancelRoute from './projects/[id]/promotions/[pid]/cancel/route'
import * as backRoute from './projects/[id]/back-promotions/route'
import * as runRoute from './projects/[id]/runs/[rid]/route'

const BASE_URL = 'http://127.0.0.1:3000'
const ENV_KEYS = ['HOME', 'USERPROFILE', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'OPENDEPLOY_ORG_SOURCE', 'OPENDEPLOY_DATA_DIR'] as const
const TIMEOUT = 180_000
const savedEnv: Record<string, string | undefined> = {}

// Response bodies are inspected loosely in these tests.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>
type Params = Record<string, string>
type Handler = (request: Request, context: { params: Promise<never> }) => Promise<Response>

let base: string
let projectId: string
let root: string
let stageIds: string[] = []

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
  return res.stdout
}

beforeAll(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'od-pipeline-routes-')))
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
  process.env.OPENDEPLOY_DATA_DIR = path.join(base, 'data')
  resetConfigForTests()
  setStorageForTests(new MemoryStorage())
  const seeded = await seedSampleGit()
  if (seeded.status !== 'seeded') throw new Error(`The sample project was not seeded: ${JSON.stringify(seeded)}`)
  projectId = seeded.projectId
  root = (await getStorage().projects.get(projectId))!.root
}, TIMEOUT)

afterAll(async () => {
  resetStorageForTests()
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  resetConfigForTests()
  await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

afterEach(() => {
  // Nothing: the seeded project and its promotions are shared across the ordered tests.
})

describe('guards', () => {
  it('404s an unknown project and 409s a project with Version_Control off', async () => {
    const missing = await call(storiesRoute.GET, 'GET', '/api/projects/nope/stories', { id: 'nope' })
    expect(missing.status).toBe(404)

    const plain = path.join(base, 'plain')
    await mkdir(path.join(plain, 'force-app', 'main', 'default'), { recursive: true })
    await writeFile(path.join(plain, 'sfdx-project.json'), JSON.stringify({ packageDirectories: [{ path: 'force-app', default: true }] }))
    const created = await projectsRoute.POST(
      new Request(`${BASE_URL}/api/projects`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'register', root: plain, label: 'Plain' }),
      }),
    )
    const plainId = ((await created.json()) as Json).project.id as string
    const off = await call(pipelineRoute.GET, 'GET', `/api/projects/${plainId}/pipeline`, { id: plainId })
    expect(off.status).toBe(409)
    expect(off.body.code).toBe('version_control_off')
  }, TIMEOUT)

  it('answers 409 project_busy while the Project_Lock is held', async () => {
    const held = await getProjectLock().acquire(projectId, 'promotion P0099')
    expect(held.ok).toBe(true)
    try {
      const created = await post(storiesRoute.POST, '/stories', { title: 'Busy story' })
      expect(created.status).toBe(409)
      expect(created.body).toMatchObject({ code: 'project_busy', heldBy: { operation: 'promotion P0099' } })
      const started = await post(promotionsRoute.POST, '/promotions', { sourceStageId: 'a', destStageId: 'b', storyIds: ['US-0001'] })
      expect(started.status).toBe(409)
    } finally {
      if (held.ok) await held.release()
    }
  }, TIMEOUT)
})

describe('pipeline setup', () => {
  it('returns the sample pipeline, its stage runnability, and the board', async () => {
    const res = await get(pipelineRoute.GET, '/pipeline')
    expect(res.status).toBe(200)
    expect(res.body.pipeline.stages).toHaveLength(4)
    expect(res.body.stages.every((s: Json) => s.runnability.runnable)).toBe(true)
    expect(res.body.board).toHaveLength(4)
    stageIds = res.body.pipeline.stages.map((s: Json) => s.id)
  }, TIMEOUT)

  it('rejects invalid saves with the table statuses', async () => {
    const one = await post(pipelineRoute.POST, '/pipeline', { stages: [{ environmentId: 'e', envBranch: 'main' }], mainBranch: 'main' })
    expect(one.status).toBe(400)
    expect(one.body.code).toBe('too_few_stages')
    const bad = await post(pipelineRoute.POST, '/pipeline', { stages: 'nope' })
    expect(bad.status).toBe(400)
    expect(bad.body.code).toBe('invalid_body')
    const envs = (await getStorage().pipelines.get(projectId))!.stages.map((s) => s.environmentId)
    const reserved = await post(pipelineRoute.POST, '/pipeline', {
      stages: [
        { environmentId: envs[0], envBranch: 'feature/x' },
        { environmentId: envs[1], envBranch: 'main' },
      ],
      mainBranch: 'main',
    })
    expect(reserved.status).toBe(400)
    expect(reserved.body.code).toBe('reserved_prefix')
  }, TIMEOUT)

  it('saves a valid list, creates no branches on its own, and rejects bad reorders', async () => {
    const pipeline = (await getStorage().pipelines.get(projectId))!
    const saved = await post(pipelineRoute.POST, '/pipeline', {
      stages: pipeline.stages.map((s) => ({ environmentId: s.environmentId, envBranch: s.envBranch })),
      mainBranch: 'main',
    })
    expect(saved.status).toBe(200)
    expect(saved.body.missingBranches).toEqual([])

    const created = await post(branchesRoute.POST, '/pipeline/branches', { branches: ['dev1'] })
    expect(created.status).toBe(200)
    expect(created.body.created).toEqual([])

    const badOrder = await post(reorderRoute.POST, '/pipeline/reorder', { orderedStageIds: ['x', 'y'] })
    expect(badOrder.status).toBe(400)
    expect(badOrder.body.code).toBe('reorder_invalid')
  }, TIMEOUT)

  it('toggles auto-validate and only offers validations, never deployments', async () => {
    const on = await post(autoValidateRoute.POST, '/pipeline/auto-validate', { on: true })
    expect(on.status).toBe(200)
    expect(on.body.pipeline.autoValidate).toBe(true)
    const stage = await post(autoValidateRoute.POST, '/pipeline/auto-validate', { on: true, stageId: stageIds[1] })
    expect(stage.status).toBe(200)
    const unknown = await post(autoValidateRoute.POST, '/pipeline/auto-validate', { on: true, stageId: 'nope' })
    expect(unknown.status).toBe(404)

    const offers = await post(validateRoute.POST, '/pipeline/validate', {})
    expect(offers.status).toBe(200)
    expect(Array.isArray(offers.body.offers)).toBe(true)
    expect((await post(validateRoute.POST, '/pipeline/validate', { stageId: 'nope' })).status).toBe(404)
    const before = await getStorage().deployments.list({ mode: 'sample' })
    expect(before.every((d) => d.status !== 'succeeded')).toBe(true)

    await post(autoValidateRoute.POST, '/pipeline/auto-validate', { on: false })
    await post(autoValidateRoute.POST, '/pipeline/auto-validate', { on: false, stageId: stageIds[1] })
  }, TIMEOUT)
})

describe('stories', () => {
  it('lists the sample stories', async () => {
    const res = await get(storiesRoute.GET, '/stories')
    expect(res.status).toBe(200)
    expect(res.body.stories.map((s: Json) => s.id)).toEqual(['US-0001', 'US-0002', 'US-0003'])
  }, TIMEOUT)

  it('labels an agent-created story with its Client_Identity and a user-created one with null (R25.5)', async () => {
    await getStorage().agentOrigins.record('story', projectId, 'US-0002', { name: 'Cursor', version: '0.9' }, 'session-1')
    const res = await get(storiesRoute.GET, '/stories')
    const startedBy = Object.fromEntries(res.body.stories.map((s: Json) => [s.id, s.startedBy]))
    expect(startedBy['US-0002']).toEqual({ kind: 'agent', client: 'Cursor', version: '0.9' })
    expect(startedBy['US-0001']).toBeNull()
    // The same story id in another project is not labelled.
    await getStorage().agentOrigins.record('story', 'other-project', 'US-0003', { name: 'Cursor', version: '0.9' }, 'session-1')
    expect((await get(storiesRoute.GET, '/stories')).body.stories.find((s: Json) => s.id === 'US-0003').startedBy).toBeNull()
  }, TIMEOUT)

  it('creates a story (201) and rejects bad titles (400)', async () => {
    const created = await post(storiesRoute.POST, '/stories', { title: '  New work  ' })
    expect(created.status).toBe(201)
    expect(created.body.story).toMatchObject({ id: 'US-0004', title: 'New work', changeList: [], startedBy: null })
    const empty = await post(storiesRoute.POST, '/stories', { title: '   ' })
    expect(empty.status).toBe(400)
    expect(empty.body).toMatchObject({ code: 'invalid_title', rule: 'empty' })
    const long = await post(storiesRoute.POST, '/stories', { title: 'x'.repeat(81) })
    expect(long.status).toBe(400)
    expect(long.body.rule).toBe('too_long')
    const stage = await post(storiesRoute.POST, '/stories', { title: 'Bad stage', startStageId: 'nope' })
    expect(stage.status).toBe(400)
  }, TIMEOUT)

  it('commits selected components to the story branch', async () => {
    const dir = path.join(root, 'force-app', 'main', 'default', 'classes')
    await mkdir(dir, { recursive: true })
    await writeFile(path.join(dir, 'RouteTest.cls'), 'public class RouteTest {}\n')
    await writeFile(path.join(dir, 'RouteTest.cls-meta.xml'), '<?xml version="1.0" encoding="UTF-8"?>\n<ApexClass xmlns="http://soap.sforce.com/2006/04/metadata"><apiVersion>62.0</apiVersion><status>Active</status></ApexClass>\n')

    const url = '/stories/US-0004/commit'
    const sid = { sid: 'US-0004' }
    expect((await post(commitRoute.POST, url, { source: 'local', componentIds: ['ApexClass:RouteTest'], message: '  ' }, sid)).status).toBe(400)
    const none = await post(commitRoute.POST, url, { source: 'local', componentIds: ['ApexClass:Nope'], message: 'm' }, sid)
    expect(none.status).toBe(400)
    expect(none.body.code).toBe('nothing_selected')
    expect((await post(commitRoute.POST, '/stories/US-9999/commit', { source: 'local', componentIds: ['ApexClass:RouteTest'], message: 'm' }, { sid: 'US-9999' })).status).toBe(404)
    expect((await post(commitRoute.POST, url, { source: 'bogus' }, sid)).status).toBe(400)

    const ok = await post(commitRoute.POST, url, { source: 'local', componentIds: ['ApexClass:RouteTest'], message: 'Add RouteTest' }, sid)
    expect(ok.status).toBe(201)
    expect(ok.body.committed).toEqual(['ApexClass:RouteTest'])
    expect(ok.body.story.changeList).toContain('ApexClass:RouteTest')
    expect(ok.body.branch).toBe('feature/US-0004')
    expect(await g(root, ['log', '-1', '--format=%s', 'feature/US-0004'])).toMatch(/^US-0004/)
    await g(root, ['switch', 'main'])
  }, TIMEOUT)
})

describe('promotions', () => {
  let promotionId = ''
  let runId = ''

  it('rejects bad start requests', async () => {
    const empty = await post(promotionsRoute.POST, '/promotions', { sourceStageId: stageIds[0], destStageId: stageIds[1], storyIds: [] })
    expect(empty.status).toBe(400)
    expect(empty.body.code).toBe('no_stories')
    const noChanges = await post(promotionsRoute.POST, '/promotions', {
      sourceStageId: stageIds[0],
      destStageId: stageIds[1],
      storyIds: ['US-0005'],
    })
    expect(noChanges.status).toBe(404)
    const backwards = await post(promotionsRoute.POST, '/promotions', {
      sourceStageId: stageIds[1],
      destStageId: stageIds[0],
      storyIds: ['US-0001'],
    })
    expect(backwards.status).toBe(400)
    expect(backwards.body.code).toBe('invalid_stage')
    const invalid = await post(promotionsRoute.POST, '/promotions', { destStageId: stageIds[1] })
    expect(invalid.status).toBe(400)
  }, TIMEOUT)

  it('starts a promotion with 202, the state, and the latest run; refuses a second one', async () => {
    const started = await post(promotionsRoute.POST, '/promotions', {
      sourceStageId: stageIds[0],
      destStageId: stageIds[1],
      storyIds: ['US-0001'],
    })
    expect(started.status).toBe(202)
    expect(started.body.promotion).toMatchObject({ id: 'P0001', state: 'merged', branch: 'promotion/P0001-int' })
    expect(started.body.run.status).toBe('running')
    promotionId = started.body.promotion.id
    runId = started.body.run.id

    const second = await post(promotionsRoute.POST, '/promotions', {
      sourceStageId: stageIds[0],
      destStageId: stageIds[1],
      storyIds: ['US-0002'],
    })
    expect(second.status).toBe(409)
    expect(second.body.code).toBe('promotion_active')

    const list = await get(promotionsRoute.GET, '/promotions')
    expect(list.status).toBe(200)
    expect(list.body.promotions).toHaveLength(1)
    expect(list.body.promotions[0]).toMatchObject({ id: promotionId, latestRunId: runId, startedBy: null })
  }, TIMEOUT)

  it('labels an agent-created promotion with its Client_Identity (R25.5)', async () => {
    await getStorage().agentOrigins.record('promotion', projectId, promotionId, { name: 'Claude Code', version: '1.2.0' }, 'session-2')
    const list = await get(promotionsRoute.GET, '/promotions')
    expect(list.body.promotions[0].startedBy).toEqual({ kind: 'agent', client: 'Claude Code', version: '1.2.0' })
  }, TIMEOUT)

  it('returns one run with its merge results and log, and 404s an unknown run', async () => {
    const run = await get(runRoute.GET, `/runs/${runId}`, { rid: runId })
    expect(run.status).toBe(200)
    expect(run.body.run.mergeResults).toEqual([{ storyId: 'US-0001', result: 'merged' }])
    expect(run.body.logs.length).toBeGreaterThan(0)
    expect((await get(runRoute.GET, '/runs/nope', { rid: 'nope' })).status).toBe(404)
  }, TIMEOUT)

  it('maps wrong-state and unknown-promotion step failures', async () => {
    const pid = { pid: promotionId }
    const retry = await post(retryRoute.POST, `/promotions/${promotionId}/retry`, {}, pid)
    expect(retry.status).toBe(409)
    expect(retry.body.code).toBe('wrong_state')
    const confirm = await post(confirmRoute.POST, `/promotions/${promotionId}/confirm`, { typedLabel: 'Production' }, pid)
    expect(confirm.status).toBe(409)
    expect((await post(confirmRoute.POST, `/promotions/${promotionId}/confirm`, {}, pid)).status).toBe(400)
    expect((await post(cancelRoute.POST, '/promotions/P0099/cancel', {}, { pid: 'P0099' })).status).toBe(404)
  }, TIMEOUT)

  it('cancels a paused promotion and frees the project', async () => {
    const canceled = await post(cancelRoute.POST, `/promotions/${promotionId}/cancel`, {}, { pid: promotionId })
    expect(canceled.status).toBe(200)
    expect(canceled.body.promotion.state).toBe('canceled')
    const again = await post(cancelRoute.POST, `/promotions/${promotionId}/cancel`, {}, { pid: promotionId })
    expect(again.status).toBe(409)
  }, TIMEOUT)

  it('lists missing stories and rejects back-promotions that are not allowed', async () => {
    const missing = await get(backRoute.GET, `/back-promotions?destStageId=${stageIds[0]}`)
    expect(missing.status).toBe(200)
    expect(missing.body.stories).toEqual([])
    expect((await get(backRoute.GET, '/back-promotions')).status).toBe(400)

    const present = await post(backRoute.POST, '/back-promotions', { destStageId: stageIds[0], storyIds: ['US-0001'] })
    expect(present.status).toBe(400)
    expect(present.body.code).toBe('story_already_present')

    const notMissing = await post(backRoute.POST, '/back-promotions', { destStageId: stageIds[1], storyIds: ['US-0001'] })
    expect(notMissing.status).toBe(400)
    expect(notMissing.body.code).toBe('story_not_missing')
  }, TIMEOUT)
})
