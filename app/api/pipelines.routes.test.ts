/**
 * Route tests for `GET /api/pipelines` and the Pipeline_Diagram fields of
 * `GET /api/projects/[id]/pipeline` (pipeline-project-ux-and-org-tracking task
 * 6.1; R1.5, R1.9, R1.10, R1.11), against the seeded sample Git project in
 * sample mode with MemoryStorage. Runs are recorded through the
 * Storage_Interface. Git's global and system config are isolated.
 */

import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { resetConfigForTests } from '@/lib/config'
import { seedSampleGit } from '@/lib/pipeline/sample'
import { getStorage, resetStorageForTests, setStorageForTests } from '@/lib/storage'
import { MemoryStorage } from '@/lib/storage/memory'

import * as pipelinesRoute from './pipelines/route'
import * as projectsRoute from './projects/route'
import * as pipelineRoute from './projects/[id]/pipeline/route'

const BASE_URL = 'http://127.0.0.1:3000'
const ENV_KEYS = ['HOME', 'USERPROFILE', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'OPENDEPLOY_ORG_SOURCE', 'OPENDEPLOY_DATA_DIR'] as const
const TIMEOUT = 180_000
const savedEnv: Record<string, string | undefined> = {}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>
type Handler = (request: Request, context: { params: Promise<never> }) => Promise<Response>

let base: string
let projectId: string

async function getPipeline(id = projectId): Promise<{ status: number; body: Json }> {
  const response = await (pipelineRoute.GET as Handler)(new Request(`${BASE_URL}/api/projects/${id}/pipeline`), {
    params: Promise.resolve({ id }) as Promise<never>,
  })
  return { status: response.status, body: (await response.json()) as Json }
}

/** Records a promotion and one run into `destStageId` with the given status and start time. */
async function recordRun(sourceStageId: string, destStageId: string, destEnvBranch: string, status: 'running' | 'failed' | 'succeeded', startedAt: string) {
  const storage = getStorage()
  const promotion = await storage.promotions.create({
    projectId,
    sourceStageId,
    destStageId,
    storyIds: ['US-0001'],
    isBackPromotion: false,
    destEnvBranch,
  })
  const run = await storage.pipelineRuns.create({
    promotionId: promotion.id,
    projectId,
    sourceStageId,
    destStageId,
    storyIds: ['US-0001'],
    branch: promotion.branch,
  })
  await storage.pipelineRuns.update(run.id, { status, startedAt, finishedAt: status === 'running' ? null : startedAt })
  if (status !== 'running') await storage.promotions.setState(projectId, promotion.id, status === 'failed' ? 'failed' : 'completed')
  return run.id
}

beforeAll(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'od-pipelines-routes-')))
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

describe('GET /api/pipelines', () => {
  it('lists only the projects that have a Pipeline (R1.11)', async () => {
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
    expect(created.status).toBe(201)

    const response = await pipelinesRoute.GET()
    expect(response.status).toBe(200)
    const body = (await response.json()) as Json
    expect(body.pipelines).toHaveLength(1)
    expect(body.pipelines[0]).toMatchObject({ projectId, mainBranch: 'main', stageCount: 5 })
    expect(typeof body.pipelines[0].label).toBe('string')
  }, TIMEOUT)
})

describe('GET /api/projects/[id]/pipeline diagram fields', () => {
  it('keeps the existing fields and adds type, destination, status, counts, and availability (R1.5, R1.9, R1.10)', async () => {
    const { status, body } = await getPipeline()
    expect(status).toBe(200)
    expect(body.pipeline.id).toBeTruthy()
    expect(Array.isArray(body.board)).toBe(true)
    expect(body.activeRun).toBe(false)
    const stages = body.stages as Json[]
    // The sample branching pipeline (R15.1): Dev → QA → UAT → Production, and Hotfix → Production.
    expect(stages.map((s) => s.stageType)).toEqual(['build', 'build', 'test', 'test', 'production'])
    expect(stages.map((s) => s.destinationStageId)).toEqual([stages[1].id, stages[2].id, stages[4].id, stages[4].id, null])
    for (const stage of stages) {
      expect(stage.runnability).toBeDefined()
      expect(stage.environmentLabel).toBeTruthy()
      expect(stage.status).toBe('none')
      expect(stage.latestRun).toBeNull()
      expect(stage.recentRuns).toEqual([])
      expect(stage.availability).toEqual({ available: true })
    }
    // Every sample story starts in the first stage, so all are ahead of it and none behind.
    const storyIds = (await getStorage().userStories.list(projectId)).map((s) => s.id).sort()
    expect(storyIds.length).toBeGreaterThan(0)
    expect(stages[0].counts).toEqual({ ahead: storyIds, behind: [] })
    expect(stages[1].counts).toEqual({ ahead: [], behind: [] })
    expect(stages[4].counts).toBeNull()
  }, TIMEOUT)

  it('shows the status of the latest run into each stage and flags an active run (R1.9, R1.13)', async () => {
    const before = (await getPipeline()).body.stages as Json[]
    const [dev, qa] = before
    await recordRun(dev.id, qa.id, qa.envBranch, 'failed', '2026-01-01T10:00:00.000Z')
    let body = (await getPipeline()).body
    expect(body.stages[1].status).toBe('failed')
    expect(body.activeRun).toBe(false)

    const runningId = await recordRun(dev.id, qa.id, qa.envBranch, 'running', '2026-01-01T11:00:00.000Z')
    body = (await getPipeline()).body
    expect(body.stages[1].status).toBe('running')
    expect(body.stages[1].latestRun.id).toBe(runningId)
    expect(body.stages[1].recentRuns).toHaveLength(2)
    expect(body.stages[0].status).toBe('none')
    expect(body.activeRun).toBe(true)

    const storage = getStorage()
    await storage.pipelineRuns.update(runningId, { status: 'succeeded', finishedAt: '2026-01-01T11:05:00.000Z' })
    const [active] = (await storage.promotions.list(projectId)).filter((p) => p.state === 'created')
    await storage.promotions.setState(projectId, active.id, 'completed')
    body = (await getPipeline()).body
    expect(body.stages[1].status).toBe('succeeded')
    expect(body.activeRun).toBe(false)
  }, TIMEOUT)

  it('marks a stage unavailable with the reason when its Environment is removed (R1.10)', async () => {
    const stages = (await getPipeline()).body.stages as Json[]
    await getStorage().environments.remove(stages[2].environmentId)
    const after = (await getPipeline()).body.stages as Json[]
    expect(after[2].availability).toMatchObject({ available: false, reason: 'removed' })
    expect(after[2].availability.message).toBeTruthy()
    expect(after[0].availability).toEqual({ available: true })
  }, TIMEOUT)
})
