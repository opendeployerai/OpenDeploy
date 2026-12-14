/**
 * Pipeline_Diagram data after Pipeline_Run status changes (pipeline-project-ux-and-org-tracking
 * task 14.2, R1.9, R1.13): the seeded sample branching pipeline (Dev → QA → UAT → Production,
 * and Hotfix → Production), a real Hotfix → Production promotion through the route handlers
 * with the SampleOrgGateway on a controllable clock, and the pipeline route the diagram polls.
 * Every status change is visible on the next poll, and the diagram polls at most every
 * 5 seconds. Git's global and system config are isolated through a temp HOME.
 */
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { ACTIVE_REFRESH_MS, IDLE_REFRESH_MS } from '@/components/pipeline-diagram'
import { resetConfigForTests } from '@/lib/config'
import { createJobMonitor } from '@/lib/deployments/job-monitor'
import { runGit } from '@/lib/git/runner'
import { seedSampleGit } from '@/lib/pipeline/sample'
import { setOrgGatewayForTests } from '@/lib/salesforce'
import { SAMPLE_RUN_DURATION_MS, SampleOrgGateway } from '@/lib/salesforce/sample-gateway'
import { getStorage, resetStorageForTests, setStorageForTests } from '@/lib/storage'
import { MemoryStorage } from '@/lib/storage/memory'

import * as storiesRoute from './projects/[id]/stories/route'
import * as commitRoute from './projects/[id]/stories/[sid]/commit/route'
import * as pipelineRoute from './projects/[id]/pipeline/route'
import * as promotionsRoute from './projects/[id]/promotions/route'
import * as validateRoute from './projects/[id]/promotions/[pid]/validate/route'
import * as syncRoute from './projects/[id]/promotions/[pid]/sync/route'
import * as confirmRoute from './projects/[id]/promotions/[pid]/confirm/route'

const BASE_URL = 'http://127.0.0.1:3000'
const ENV_KEYS = ['HOME', 'USERPROFILE', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'OPENDEPLOY_ORG_SOURCE', 'OPENDEPLOY_DATA_DIR'] as const
const TIMEOUT = 300_000
const CLASSES = 'force-app/main/default/classes'
const META =
  '<?xml version="1.0" encoding="UTF-8"?>\n<ApexClass xmlns="http://soap.sforce.com/2006/04/metadata"><apiVersion>62.0</apiVersion><status>Active</status></ApexClass>\n'
const FINAL_OR_PAUSED = ['completed', 'awaiting_confirmation', 'failed', 'canceled', 'blocked_merge']
/** Stage indexes in the sample pipeline (R15.1). */
const HOTFIX = 3
const PROD = 4
const savedEnv: Record<string, string | undefined> = {}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>
type Params = Record<string, string>
type Handler = (request: Request, context: { params: Promise<never> }) => Promise<Response>

let base: string
let dataDir: string
let projectId: string
let root: string
let stageIds: string[] = []
let clockMs: number
let gateway: SampleOrgGateway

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
const post = (handler: unknown, sub: string, body?: unknown, extra: Params = {}) =>
  call(handler, 'POST', api(sub), { id: projectId, ...extra }, body ?? {})
/** One poll of the Pipeline_Diagram's data. */
const poll = async () => (await call(pipelineRoute.GET, 'GET', api('/pipeline'), { id: projectId })).body

async function g(cwd: string, args: string[]): Promise<string> {
  const res = await runGit({ args, cwd, class: 'local' }, { allowedRoots: [base] })
  if (!res.ok) throw new Error(`git ${args.join(' ')} failed: ${res.error.message}`)
  return res.stdout.trim()
}

const monitor = () => createJobMonitor({ gateway: async () => gateway, now: () => clockMs, dataDir: () => dataDir })

/** Advances the sample clock until the promotion completes or pauses. */
async function settle(pid: string) {
  for (let i = 0; i < 8; i += 1) {
    clockMs += SAMPLE_RUN_DURATION_MS
    await monitor().tick()
    const res = await post(syncRoute.POST, `/promotions/${pid}/sync`, {}, { pid })
    if (FINAL_OR_PAUSED.includes(res.body.promotion?.state)) return res
  }
  throw new Error(`Promotion ${pid} did not settle.`)
}

beforeAll(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'od-pipeline-refresh-')))
  const home = path.join(base, 'home')
  await mkdir(home)
  const globalConfig = path.join(home, '.gitconfig')
  await writeFile(globalConfig, '[core]\n\tautocrlf = false\n')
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
}, TIMEOUT)

describe('pipeline refresh after a run status change (R1.13)', () => {
  it('polls at most every 5 seconds, and every 3 seconds while a run is active', () => {
    expect(ACTIVE_REFRESH_MS).toBeLessThanOrEqual(5_000)
    expect(IDLE_REFRESH_MS).toBeLessThanOrEqual(5_000)
  })

  it('shows a Hotfix → Production run as running, then succeeded, on the next poll', async () => {
    const initial = await poll()
    expect(initial.activeRun).toBe(false)
    expect(initial.stages.map((s: Json) => s.destinationStageId)).toEqual([stageIds[1], stageIds[2], stageIds[PROD], stageIds[PROD], null])
    expect(initial.stages.map((s: Json) => s.status)).toEqual(['none', 'none', 'none', 'none', 'none'])

    // A story that starts in Hotfix, with one new class on its Feature_Branch.
    const created = await post(storiesRoute.POST, '/stories', { title: 'Hotfix refresh', startStageId: stageIds[HOTFIX] })
    expect(created.status).toBe(201)
    const storyId = created.body.story.id as string
    await mkdir(path.join(root, CLASSES), { recursive: true })
    await writeFile(path.join(root, CLASSES, 'HotfixRefresh.cls'), 'public class HotfixRefresh {}\n')
    await writeFile(path.join(root, CLASSES, 'HotfixRefresh.cls-meta.xml'), META)
    const committed = await post(
      commitRoute.POST,
      `/stories/${storyId}/commit`,
      { source: 'local', componentIds: ['ApexClass:HotfixRefresh'], message: 'Add HotfixRefresh' },
      { sid: storyId },
    )
    expect(committed.status).toBe(201)
    await g(root, ['switch', 'main'])

    const started = await post(promotionsRoute.POST, '/promotions', {
      sourceStageId: stageIds[HOTFIX],
      destStageId: stageIds[PROD],
      storyIds: [storyId],
    })
    expect(started.status).toBe(202)
    expect(started.body.run.status).toBe('running')
    const pid = started.body.promotion.id as string
    const runId = started.body.run.id as string

    const running = await poll()
    expect(running.activeRun).toBe(true)
    expect(running.stages[PROD]).toMatchObject({ status: 'running', latestRun: { id: runId } })
    expect(running.stages[HOTFIX].status).toBe('none')

    expect((await post(validateRoute.POST, `/promotions/${pid}/validate`, {}, { pid })).status).toBe(202)
    const waiting = await settle(pid)
    expect(waiting.body.promotion.state).toBe('awaiting_confirmation')
    expect((await poll()).stages[PROD].status).toBe('running')

    const confirmed = await post(confirmRoute.POST, `/promotions/${pid}/confirm`, { typedLabel: 'Production' }, { pid })
    expect(confirmed.status).toBe(202)
    const done = await settle(pid)
    expect(done.body.promotion.state).toBe('completed')
    expect(done.body.run.status).toBe('succeeded')

    const finished = await poll()
    expect(finished.activeRun).toBe(false)
    expect(finished.stages[PROD]).toMatchObject({ status: 'succeeded', latestRun: { id: runId } })
    expect(finished.stages.slice(0, PROD).map((s: Json) => s.status)).toEqual(['none', 'none', 'none', 'none'])
  }, TIMEOUT)
})
