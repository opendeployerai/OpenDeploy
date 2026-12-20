/**
 * Route test for Pipeline_Canvas editing (project-page-ux task 5.10, R4.6, R5.3, R5.4) against the
 * sample Git project in sample mode with MemoryStorage. The bodies are built the way the canvas
 * dialogs build them (`insertStage` / `removeStage` and `buildSaveBody`) and sent to the real
 * `POST /api/projects/[id]/pipeline` route. Git's global and system config are isolated through a
 * temp HOME, GIT_CONFIG_GLOBAL, and GIT_CONFIG_NOSYSTEM.
 */
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { resetConfigForTests } from '@/lib/config'
import { runGit } from '@/lib/git/runner'
import { insertStage, removeStage } from '@/lib/pipeline/canvas-edit'
import { buildSaveBody, draftsFromPipeline } from '@/lib/pipeline/pipeline-setup-view'
import { seedSampleGit } from '@/lib/pipeline/sample'
import type { Pipeline } from '@/lib/pipeline/types'
import { getStorage, resetStorageForTests, setStorageForTests } from '@/lib/storage'
import { MemoryStorage } from '@/lib/storage/memory'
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
let root: string

async function savePipeline(body: unknown) {
  const request = new Request(`${BASE_URL}/api/projects/${projectId}/pipeline`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const response = await (pipelineRoute.POST as Handler)(request, { params: Promise.resolve({ id: projectId }) as Promise<never> })
  return { status: response.status, body: (await response.json()) as Json }
}

async function branchCommit(branch: string): Promise<string | null> {
  const res = await runGit({ args: ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], cwd: root, class: 'local' }, { allowedRoots: [base] })
  return res.ok ? res.stdout.trim() : null
}

const savedPipeline = async (): Promise<Pipeline> => (await getStorage().pipelines.get(projectId))!
const stageByBranch = (pipeline: Pipeline, branch: string) => pipeline.stages.find((s) => s.envBranch === branch)!

beforeAll(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'od-canvas-edit-routes-')))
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

describe('Pipeline_Canvas edits through the pipeline save route', () => {
  it('removes a stage, reroutes its feeders, and keeps its Environment, branch, and commits (R5.3, R5.4)', async () => {
    const before = await savedPipeline()
    const qa = stageByBranch(before, 'int')
    const dev = stageByBranch(before, 'dev1')
    const uat = stageByBranch(before, 'uat')
    expect(dev.destinationStageId).toBe(qa.id)
    const commit = await branchCommit('int')
    expect(commit).not.toBeNull()

    const removed = await savePipeline(buildSaveBody(removeStage(draftsFromPipeline(before), qa.id)))
    expect(removed.status).toBe(200)
    expect(removed.body.missingBranches).toEqual([])

    const after = await savedPipeline()
    expect(after.stages.map((s) => s.envBranch)).not.toContain('int')
    expect(after.stages).toHaveLength(before.stages.length - 1)
    expect(stageByBranch(after, 'dev1').destinationStageId).toBe(stageByBranch(after, 'uat').id)
    // Other destinations are unchanged, matched by Environment because ids may be reassigned.
    const destEnv = (p: Pipeline, branch: string) => {
      const dest = stageByBranch(p, branch).destinationStageId
      return p.stages.find((s) => s.id === dest)?.environmentId ?? null
    }
    for (const branch of ['uat', 'hotfix', 'main']) expect(destEnv(after, branch)).toBe(destEnv(before, branch))
    expect(destEnv(before, 'uat')).toBe(stageByBranch(before, 'main').environmentId)
    expect(uat.environmentId).toBe(stageByBranch(after, 'uat').environmentId)

    // The Environment and the branch with its commits are kept (R5.4).
    const environment = await getStorage().environments.get(qa.environmentId)
    expect(environment).not.toBeNull()
    expect(environment!.removedAt).toBeNull()
    expect(await branchCommit('int')).toBe(commit)
  }, TIMEOUT)

  it('adds the removed Environment back between Dev and UAT with its old branch, needing no new branch (R4.6)', async () => {
    const before = await savedPipeline()
    const dev = stageByBranch(before, 'dev1')
    const uat = stageByBranch(before, 'uat')
    const qaEnvironmentId = (await getStorage().environments.list()).find(
      (env) => env.removedAt === null && !before.stages.some((s) => s.environmentId === env.id) && env.label === 'QA',
    )!.id

    const drafts = insertStage(draftsFromPipeline(before), { kind: 'connector', fromKey: dev.id, toKey: uat.id }, {
      key: 'new-qa',
      environmentId: qaEnvironmentId,
      envBranch: 'int',
    })
    const added = await savePipeline(buildSaveBody(drafts))
    expect(added.status).toBe(200)
    expect(added.body.missingBranches).toEqual([])

    const after = await savedPipeline()
    const qa = stageByBranch(after, 'int')
    expect(qa.environmentId).toBe(qaEnvironmentId)
    expect(qa.stageType).toBe('test')
    expect(stageByBranch(after, 'dev1').destinationStageId).toBe(qa.id)
    expect(qa.destinationStageId).toBe(stageByBranch(after, 'uat').id)
  }, TIMEOUT)
})
