/**
 * Integration tests for back-promotion in lib/pipeline/promotion-runner.ts
 * (task 12.10, R22.3-R22.5): temporary repositories with isolated Git config,
 * MemoryStorage, SampleOrgGateway, and a temp Data_Directory.
 */

import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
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
import { setOrgGatewayForTests } from '@/lib/salesforce'
import { SAMPLE_RUN_DURATION_MS, SampleOrgGateway } from '@/lib/salesforce/sample-gateway'
import { resetStorageForTests, setStorageForTests } from '@/lib/storage'
import { MemoryStorage } from '@/lib/storage/memory'
import { createPipelineService } from './pipelines'
import { createPromotionRunner, type PromotionRunner } from './promotion-runner'
import { createStageStatusService, currentStage } from './status'
import type { Pipeline } from './types'
import { createWorktreeManager } from './worktree'

const ENV_KEYS = ['HOME', 'USERPROFILE', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'] as const
const savedEnv: Record<string, string | undefined> = {}
const CLASS_REL = 'force-app/main/default/classes/A.cls'

let base: string
let dataDir: string
let counter = 0
let tmpCounter = 0
let clockMs: number
let storage: MemoryStorage
let lock: ProjectLock
let gateway: SampleOrgGateway
let runner: PromotionRunner

const now = () => new Date(clockMs)

async function g(cwd: string, args: string[]): Promise<string> {
  const res = await runGit({ args, cwd, class: 'local' }, { allowedRoots: [base] })
  if (!res.ok) throw new Error(`git ${args.join(' ')} failed: ${res.error.message}`)
  return res.stdout.trim()
}

type Setup = { project: LocalProject; pipeline: Pipeline }

/** A VC project on `main` with branches `dev`, `qa`; pipeline dev -> qa -> prod (`main`), user on `main`. */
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

/** Commits to `A.cls` on `branch` through a throwaway worktree. */
async function commitOn(root: string, branch: string, content: string, message: string): Promise<void> {
  const tmp = path.join(base, `tmp-${++tmpCounter}`)
  await g(root, ['worktree', 'add', '--', tmp, branch])
  await writeFile(path.join(tmp, CLASS_REL), content)
  await g(tmp, ['add', '--all'])
  await g(tmp, ['commit', `--message=${message}`])
  await g(root, ['worktree', 'remove', '--', tmp])
}

/** A story starting at `startIndex`; when `intoMain` its Feature_Branch is merged into `main` (the prod branch). */
async function newStory(s: Setup, startIndex: number, intoMain: boolean): Promise<string> {
  const story = await storage.userStories.create({
    projectId: s.project.id,
    title: 'Change A',
    startStageId: s.pipeline.stages[startIndex].id,
  })
  await g(s.project.root, ['branch', `feature/${story.id}`, 'main'])
  await commitOn(s.project.root, `feature/${story.id}`, 'public class A { /* from story */ }\n', `${story.id}: change A`)
  await storage.userStories.addChanges(s.project.id, story.id, ['ApexClass:A'])
  if (intoMain) await g(s.project.root, ['merge', '--no-ff', '-m', `${story.id} into main`, `feature/${story.id}`])
  return story.id
}

const back = (s: Setup, from: number, to: number, storyIds: string[]) => ({
  projectId: s.project.id,
  sourceStageId: s.pipeline.stages[from].id,
  destStageId: s.pipeline.stages[to].id,
  storyIds,
  backPromotion: true,
})

beforeAll(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'opendeploy-back-promotion-')))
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
  gateway = new SampleOrgGateway({ now: () => clockMs })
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
    statuses: () => createStageStatusService({ storage: () => storage, now }),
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

describe('back-promotion (R22.3-R22.5)', { timeout: 120_000 }, () => {
  it('rejects a story already present in the destination', async () => {
    const s = await newSetup()
    const story = await newStory(s, 1, true) // starts in qa, so it is present there
    expect(await runner.start(back(s, 2, 1, [story]))).toMatchObject({ ok: false, reason: 'story_already_present', storyId: story })
    expect(await storage.promotions.list(s.project.id)).toEqual([])
  })

  it('rejects a story not present in any Higher_Stage', async () => {
    const s = await newSetup()
    const story = await newStory(s, 0, true) // starts in dev, nothing above
    expect(await runner.start(back(s, 2, 1, [story]))).toMatchObject({ ok: false, reason: 'story_not_missing', storyId: story })
  })

  it('rejects a story whose Feature_Branch Git does not find in the higher stage', async () => {
    const s = await newSetup()
    const story = await newStory(s, 2, false) // status says prod, but main lacks the branch
    expect(await runner.start(back(s, 2, 1, [story]))).toMatchObject({ ok: false, reason: 'story_not_missing', storyId: story })
    expect(await storage.promotions.list(s.project.id)).toEqual([])
  })

  it('rejects a back-promotion whose destination is not lower than the source', async () => {
    const s = await newSetup()
    const story = await newStory(s, 2, true)
    expect(await runner.start(back(s, 1, 2, [story]))).toMatchObject({ ok: false, reason: 'invalid_stage' })
  })

  it('deploys a Git-confirmed missing story into the lower stage and keeps its current stage', async () => {
    const s = await newSetup()
    const story = await newStory(s, 2, true)
    const userBranch = await g(s.project.root, ['branch', '--show-current'])
    const qaBefore = await g(s.project.root, ['rev-parse', 'qa'])

    const started = await runner.start(back(s, 2, 1, [story]))
    expect(started).toMatchObject({ ok: true, outcome: 'merged', promotion: { isBackPromotion: true } })
    if (!started.ok) return
    const id = started.promotion.id

    expect(await runner.validate(s.project.id, id)).toMatchObject({ ok: true, promotion: { state: 'validating' } })
    clockMs += SAMPLE_RUN_DURATION_MS
    await createJobMonitor({ storage: () => storage, gateway: async () => gateway, now: () => clockMs, dataDir: () => dataDir }).tick()
    expect(await runner.sync(s.project.id, id)).toMatchObject({ ok: true, promotion: { state: 'deploying' } })
    clockMs += SAMPLE_RUN_DURATION_MS
    await createJobMonitor({ storage: () => storage, gateway: async () => gateway, now: () => clockMs, dataDir: () => dataDir }).tick()
    expect(await runner.sync(s.project.id, id)).toMatchObject({ ok: true, promotion: { state: 'completed' } })

    const rows = await storage.storyStageStatuses.forProject(s.project.id)
    expect(rows.find((r) => r.storyId === story && r.stageId === s.pipeline.stages[1].id)).toMatchObject({
      value: 'deployed',
      promotionId: id,
    })
    // R22.4: the current stage stays the highest present stage.
    const userStory = (await storage.userStories.list(s.project.id)).find((u) => u.id === story)!
    expect(currentStage(s.pipeline, rows, userStory).id).toBe(s.pipeline.stages[2].id)
    expect(await g(s.project.root, ['rev-parse', 'qa'])).not.toBe(qaBefore)
    expect(await g(s.project.root, ['branch', '--show-current'])).toBe(userBranch)

    // R22.5: once deployed there, the story is no longer offered for that stage.
    expect(await runner.start(back(s, 2, 1, [story]))).toMatchObject({ ok: false, reason: 'story_already_present' })
  })
})
