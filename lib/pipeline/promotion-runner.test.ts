/**
 * Integration tests for lib/pipeline/promotion-runner.ts (promotion start and
 * Feature_Branch merges) in temporary repositories. Git's global and system
 * config are isolated (temp HOME, GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM) and
 * each repository has a local identity. Storage is MemoryStorage; the
 * Data_Directory is a temp folder, and the Git_Runner's allowed roots come from
 * `gitRootsFor`, so worktree containment (amended R8.2) is exercised.
 */

import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createOrgRegistry } from '@/lib/environments/registry'
import { gitRootsFor, runGit, setGitRootsResolver } from '@/lib/git/runner'
import { createInProcessProjectLock, type ProjectLock } from '@/lib/projects/lock'
import type { LocalProject } from '@/lib/projects/types'
import { SampleOrgGateway } from '@/lib/salesforce/sample-gateway'
import { MemoryStorage } from '@/lib/storage/memory'
import { createPipelineService } from './pipelines'
import {
  createPromotionRunner,
  isLegalTransition,
  PROMOTION_TRANSITIONS,
  type PromotionRunner,
} from './promotion-runner'
import type { Pipeline } from './types'
import { createWorktreeManager, promotionWorktreeDir } from './worktree'

const ENV_KEYS = ['HOME', 'USERPROFILE', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'] as const
const savedEnv: Record<string, string | undefined> = {}

let base: string
let dataDir: string
let counter = 0
let storage: MemoryStorage
let lock: ProjectLock
let runner: PromotionRunner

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

type Setup = { project: LocalProject; pipeline: Pipeline }

/** A VC project on `main` with branches `qa` and `uat`, and a qa -> uat -> main pipeline. */
async function newSetup(opts: { uatBranch?: boolean } = {}): Promise<Setup> {
  const root = path.join(base, `project-${++counter}`)
  await mkdir(path.join(root, 'force-app'), { recursive: true })
  await writeFile(path.join(root, 'sfdx-project.json'), '{"packageDirectories":[{"path":"force-app","default":true}]}')
  await writeFile(path.join(root, 'force-app', 'A.cls'), 'public class A {}\n')
  await writeFile(path.join(root, 'force-app', 'B.cls'), 'public class B {}\n')
  await g(root, ['init', '-b', 'main'])
  await g(root, ['config', '--local', 'user.name', 'Test User'])
  await g(root, ['config', '--local', 'user.email', 'test@example.com'])
  await g(root, ['add', '--all'])
  await g(root, ['commit', '--message=initial'])
  await g(root, ['branch', 'qa'])
  if (opts.uatBranch !== false) await g(root, ['branch', 'uat'])
  const project = await storage.projects.create({
    mode: 'cli',
    label: `Project ${counter}`,
    root,
    defaultPackageDir: 'force-app',
  })
  await storage.projects.setVersionControl(project.id, true)

  const mkEnv = (name: string) =>
    storage.environments.create({
      username: `sample-${name}@opendeploy.sample`,
      alias: `sample-${name}`,
      label: name.toUpperCase(),
      orgType: name === 'prod' ? 'production' : 'sandbox',
      instanceUrl: null,
      mode: 'cli',
    })
  const [qa, uat, prod] = [await mkEnv('qa'), await mkEnv('uat'), await mkEnv('prod')]
  const pipeline = await storage.pipelines.save({
    projectId: project.id,
    mainBranch: 'main',
    stages: [
      { environmentId: qa.id, envBranch: 'qa' },
      { environmentId: uat.id, envBranch: 'uat' },
      { environmentId: prod.id, envBranch: 'main' },
    ],
  })
  return { project: { ...project, versionControl: true }, pipeline }
}

let tmpCounter = 0

/** Creates a story and its Feature_Branch with one commit that writes `files`; the user's checkout is untouched. */
async function newStory(
  { project, pipeline }: Setup,
  title: string,
  files: Record<string, string> | null,
): Promise<string> {
  const story = await storage.userStories.create({
    projectId: project.id,
    title,
    startStageId: pipeline.stages[0].id,
  })
  const branch = `feature/${story.id}`
  await g(project.root, ['branch', branch, 'main'])
  if (files) {
    const tmp = path.join(base, `tmp-${++tmpCounter}`)
    await g(project.root, ['worktree', 'add', '--', tmp, branch])
    for (const [name, content] of Object.entries(files)) await writeFile(path.join(tmp, 'force-app', name), content)
    await g(tmp, ['add', '--all'])
    await g(tmp, ['commit', `--message=${story.id}: ${title}`])
    await g(project.root, ['worktree', 'remove', '--', tmp])
    await storage.userStories.addChanges(
      project.id,
      story.id,
      Object.keys(files).map((f) => `ApexClass:${f.replace(/\.cls$/, '')}`),
    )
  }
  return story.id
}

const startInput = (s: Setup, storyIds: string[]) => ({
  projectId: s.project.id,
  sourceStageId: s.pipeline.stages[0].id,
  destStageId: s.pipeline.stages[1].id,
  storyIds,
})

beforeAll(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'opendeploy-promotion-')))
  const home = path.join(base, 'home')
  await mkdir(home)
  const globalConfig = path.join(home, '.gitconfig')
  await writeFile(globalConfig, '[core]\n\tautocrlf = false\n')
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key]
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.GIT_CONFIG_GLOBAL = globalConfig
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  dataDir = path.join(base, 'data')
  await mkdir(dataDir)
})

afterAll(async () => {
  setGitRootsResolver(null)
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

beforeEach(() => {
  storage = new MemoryStorage()
  lock = createInProcessProjectLock()
  setGitRootsResolver(() => gitRootsFor(storage, dataDir))
  const registry = createOrgRegistry({
    storage: () => storage,
    gateway: async () => new SampleOrgGateway(),
    mode: () => 'cli',
  })
  runner = createPromotionRunner({
    storage: () => storage,
    lock: () => lock,
    worktrees: () => createWorktreeManager({ storage: () => storage, dataDir: () => dataDir }),
    pipelines: () =>
      createPipelineService({
        storage: () => storage,
        lock: () => lock,
        listOrgs: async () => (await registry.listOrgs()).orgs,
      }),
  })
})

describe('PROMOTION_TRANSITIONS', () => {
  it('has the diagram edges and no way out of a final state', () => {
    expect(isLegalTransition('created', 'branch_created')).toBe(true)
    expect(isLegalTransition('merging', 'conflict')).toBe(true)
    expect(isLegalTransition('conflict', 'merging')).toBe(true)
    expect(isLegalTransition('created', 'merged')).toBe(false)
    for (const final of ['completed', 'failed', 'canceled', 'blocked_merge'] as const) {
      expect(PROMOTION_TRANSITIONS[final]).toEqual([])
    }
  })
})

describe('start: feature merges (R14.1-R14.3, R20.1, R20.3)', () => {
  it('creates P0001 on promotion/P0001-uat, merges each story --no-ff in id order, and leaves the user checkout alone', async () => {
    const s = await newSetup()
    const first = await newStory(s, 'A change', { 'A.cls': 'public class A { /* one */ }\n' })
    const second = await newStory(s, 'B change', { 'B.cls': 'public class B { /* two */ }\n' })
    const uatTip = await g(s.project.root, ['rev-parse', 'uat'])
    const userBranch = await g(s.project.root, ['branch', '--show-current'])

    const result = await runner.start(startInput(s, [second, first])) // given out of order
    expect(result).toMatchObject({ ok: true, outcome: 'merged', conflicts: [], push: { status: 'no_remote' } })
    if (!result.ok) return

    expect(result.promotion).toMatchObject({
      id: 'P0001',
      branch: 'promotion/P0001-uat',
      state: 'merged',
      storyIds: [first, second],
      isBackPromotion: false,
    })
    expect((await storage.promotions.get(s.project.id, 'P0001'))?.state).toBe('merged')
    expect(result.run).toMatchObject({ status: 'running', branch: 'promotion/P0001-uat' })
    expect(result.run.mergeResults).toEqual([
      { storyId: first, result: 'merged' },
      { storyId: second, result: 'merged' },
    ])

    // Merge commits name the story and the promotion; the branch holds both files; uat is unchanged.
    const merges = (await g(s.project.root, ['log', '--merges', '--format=%s', 'promotion/P0001-uat'])).split(/\r?\n/)
    expect(merges).toEqual([`${second} into P0001`, `${first} into P0001`])
    const wtDir = promotionWorktreeDir(dataDir, s.project.id, 'P0001')
    expect(await readFile(path.join(wtDir, 'force-app', 'A.cls'), 'utf8')).toContain('one')
    expect(await readFile(path.join(wtDir, 'force-app', 'B.cls'), 'utf8')).toContain('two')
    expect(await g(s.project.root, ['rev-parse', 'uat'])).toBe(uatTip)
    expect(await g(s.project.root, ['rev-parse', 'qa'])).toBe(uatTip)

    // The work ran in the worktree; the user's checkout kept its branch and files (R14.12).
    expect(await exists(promotionWorktreeDir(dataDir, s.project.id, 'P0001'))).toBe(true)
    expect(await g(s.project.root, ['branch', '--show-current'])).toBe(userBranch)
    expect(await g(s.project.root, ['status', '--porcelain'])).toBe('')

    // Each story is in_promotion in the destination stage, remembering not_present (R23.2).
    const rows = await storage.storyStageStatuses.forProject(s.project.id)
    for (const id of [first, second]) {
      expect(rows.find((r) => r.storyId === id && r.stageId === s.pipeline.stages[1].id)).toMatchObject({
        value: 'in_promotion',
        promotionId: 'P0001',
        priorValue: 'not_present',
      })
    }
  })

  it('pushes the Promotion_Branch when a Remote is set (R14.9)', async () => {
    const s = await newSetup()
    const id = await newStory(s, 'A change', { 'A.cls': 'public class A { /* pushed */ }\n' })
    const bare = path.join(base, `remote-${counter}.git`)
    await mkdir(bare)
    await g(bare, ['init', '--bare', '-b', 'main'])
    await g(s.project.root, ['remote', 'add', 'origin', bare])

    const result = await runner.start(startInput(s, [id]))
    expect(result).toMatchObject({ ok: true, outcome: 'merged', push: { status: 'pushed', remote: 'origin' } })
    expect(await g(bare, ['rev-parse', '--verify', 'refs/heads/promotion/P0001-uat'])).toBe(
      await g(s.project.root, ['rev-parse', 'promotion/P0001-uat']),
    )
  })
})

describe('start: conflicts (R21.1, R21.2)', () => {
  it('aborts the conflicting merge, keeps earlier merges, blocks the run, and names files and story', async () => {
    const s = await newSetup()
    const first = await newStory(s, 'First', { 'A.cls': 'public class A { /* first */ }\n' })
    const second = await newStory(s, 'Second', { 'A.cls': 'public class A { /* second */ }\n' })
    const third = await newStory(s, 'Third', { 'B.cls': 'public class B { /* third */ }\n' })

    const result = await runner.start(startInput(s, [first, second, third]))
    expect(result).toMatchObject({ ok: true, outcome: 'blocked', push: null })
    if (!result.ok) return
    expect(result.conflicts).toEqual([{ storyId: second, files: ['force-app/A.cls'] }])
    expect(result.promotion.state).toBe('conflict')
    expect(result.run.status).toBe('blocked')
    expect(result.run.mergeResults).toEqual([
      { storyId: first, result: 'merged' },
      { storyId: second, result: 'conflict' },
    ])
    expect(result.run.finishedAt).not.toBeNull()

    // The first merge is kept, no merge is left in progress, and the third story was not attempted.
    const wt = promotionWorktreeDir(dataDir, s.project.id, 'P0001')
    expect(await exists(wt)).toBe(true)
    expect(await g(wt, ['status', '--porcelain'])).toBe('')
    expect(await exists(path.join(wt, '.git'))).toBe(true)
    const merges = await g(s.project.root, ['log', '--merges', '--format=%s', 'promotion/P0001-uat'])
    expect(merges).toBe(`${first} into P0001`)

    const detail = await storage.pipelineRuns.logs(result.run.id)
    expect(detail.some((l) => l.level === 'error' && l.message.includes('force-app/A.cls'))).toBe(true)
  })
})

describe('start: rejections create nothing', () => {
  async function expectNothingCreated(s: Setup) {
    expect(await storage.promotions.list(s.project.id)).toEqual([])
    expect(await storage.pipelineRuns.listForPromotion(s.project.id, 'P0001')).toEqual([])
    expect(await exists(path.join(dataDir, 'worktrees', s.project.id))).toBe(false)
  }

  it('rejects an empty list, an unknown story, and a story with an empty change list (R19.11)', async () => {
    const s = await newSetup()
    const empty = await newStory(s, 'Nothing yet', null)
    expect(await runner.start(startInput(s, []))).toMatchObject({ ok: false, reason: 'no_stories' })
    expect(await runner.start(startInput(s, ['US-0999']))).toMatchObject({ ok: false, reason: 'story_unknown' })
    expect(await runner.start(startInput(s, [empty]))).toMatchObject({ ok: false, reason: 'story_empty', storyId: empty })
    await expectNothingCreated(s)
  })

  it('rejects a dirty user checkout (R14.10)', async () => {
    const s = await newSetup()
    const id = await newStory(s, 'A change', { 'A.cls': 'public class A { /* x */ }\n' })
    await writeFile(path.join(s.project.root, 'force-app', 'B.cls'), 'edited\n')
    const result = await runner.start(startInput(s, [id]))
    expect(result).toMatchObject({ ok: false, reason: 'dirty_tree' })
    expect(!result.ok && 'message' in result ? result.message : '').toContain('clean')
    await expectNothingCreated(s)
  })

  it('rejects a destination whose Environment_Branch is missing (R13.8)', async () => {
    const s = await newSetup({ uatBranch: false })
    const id = await newStory(s, 'A change', { 'A.cls': 'public class A { /* x */ }\n' })
    expect(await runner.start(startInput(s, [id]))).toMatchObject({
      ok: false,
      reason: 'stage_not_runnable',
      stageId: s.pipeline.stages[1].id,
    })
    await expectNothingCreated(s)
  })

  it('rejects a story whose Feature_Branch is gone and stages that do not move forward', async () => {
    const s = await newSetup()
    const id = await newStory(s, 'A change', null) // its branch still points at main, so `branch -d` allows deleting it
    await storage.userStories.addChanges(s.project.id, id, ['ApexClass:A'])
    await g(s.project.root, ['branch', '-d', `feature/${id}`])
    expect(await runner.start(startInput(s, [id]))).toMatchObject({ ok: false, reason: 'feature_branch_missing' })
    const backwards = { ...startInput(s, [id]), sourceStageId: s.pipeline.stages[1].id, destStageId: s.pipeline.stages[0].id }
    expect(await runner.start(backwards)).toMatchObject({ ok: false, reason: 'invalid_stage' })
    await expectNothingCreated(s)
  })

  it('rejects unknown and version-control-off projects', async () => {
    const s = await newSetup()
    expect(await runner.start({ ...startInput(s, ['US-0001']), projectId: 'nope' })).toMatchObject({ reason: 'project_unknown' })
    await storage.projects.setVersionControl(s.project.id, false)
    expect(await runner.start(startInput(s, ['US-0001']))).toMatchObject({ reason: 'vc_off' })
  })

  it('rejects a second promotion while one is active (R14.11)', async () => {
    const s = await newSetup()
    const first = await newStory(s, 'First', { 'A.cls': 'public class A { /* first */ }\n' })
    const other = await newStory(s, 'Other', { 'B.cls': 'public class B { /* other */ }\n' })
    expect(await runner.start(startInput(s, [first]))).toMatchObject({ ok: true, outcome: 'merged' })
    expect(await runner.start(startInput(s, [other]))).toMatchObject({ ok: false, reason: 'promotion_active' })
    expect(await storage.promotions.list(s.project.id)).toHaveLength(1)
  })

  it('reports project_busy while the Project_Lock is held', async () => {
    const s = await newSetup()
    const id = await newStory(s, 'A change', { 'A.cls': 'public class A { /* x */ }\n' })
    const held = await lock.acquire(s.project.id, 'git.commit')
    expect(await runner.start(startInput(s, [id]))).toMatchObject({
      ok: false,
      reason: 'project_busy',
      heldBy: { operation: 'git.commit' },
    })
    if (held.ok) await held.release()
    await expectNothingCreated(s)
  })
})

describe('start: branching pipelines (pipeline-project-ux-and-org-tracking R2.7, R2.8)', () => {
  /** qa -> uat -> main, with a hotfix lane that also promotes into main. */
  async function newBranchingSetup(): Promise<Setup & { stage: Record<'qa' | 'uat' | 'hotfix' | 'prod', string> }> {
    const s = await newSetup()
    await g(s.project.root, ['branch', 'hotfix'])
    const envs = await storage.environments.list()
    const envId = (label: string) => envs.find((e) => e.label === label)!.id
    const hotfix = await storage.environments.create({
      username: `sample-hotfix-${counter}@opendeploy.sample`,
      alias: `sample-hotfix-${counter}`,
      label: 'HOTFIX',
      orgType: 'sandbox',
      instanceUrl: null,
      mode: 'cli',
    })
    const pipeline = await storage.pipelines.save({
      projectId: s.project.id,
      mainBranch: 'main',
      stages: [
        { environmentId: envId('QA'), envBranch: 'qa' },
        { environmentId: envId('UAT'), envBranch: 'uat', destinationEnvironmentId: envId('PROD') },
        { environmentId: hotfix.id, envBranch: 'hotfix', destinationEnvironmentId: envId('PROD') },
        { environmentId: envId('PROD'), envBranch: 'main' },
      ],
    })
    const byBranch = (b: string) => pipeline.stages.find((x) => x.envBranch === b)!.id
    return { ...s, pipeline, stage: { qa: byBranch('qa'), uat: byBranch('uat'), hotfix: byBranch('hotfix'), prod: byBranch('main') } }
  }

  async function storyIn(s: Setup, startStageId: string): Promise<string> {
    const story = await storage.userStories.create({ projectId: s.project.id, title: 'Fix', startStageId })
    const branch = `feature/${story.id}`
    await g(s.project.root, ['branch', branch, 'main'])
    const tmp = path.join(base, `tmp-${++tmpCounter}`)
    await g(s.project.root, ['worktree', 'add', '--', tmp, branch])
    await writeFile(path.join(tmp, 'force-app', 'A.cls'), 'public class A { /* hotfix */ }\n')
    await g(tmp, ['add', '--all'])
    await g(tmp, ['commit', `--message=${story.id}: Fix`])
    await g(s.project.root, ['worktree', 'remove', '--', tmp])
    await storage.userStories.addChanges(s.project.id, story.id, ['ApexClass:A'])
    return story.id
  }

  it('promotes a hotfix story into its destination, the production stage, when no destination is named', async () => {
    const s = await newBranchingSetup()
    const id = await storyIn(s, s.stage.hotfix)
    const result = await runner.start({ projectId: s.project.id, sourceStageId: s.stage.hotfix, storyIds: [id] })
    expect(result).toMatchObject({ ok: true, outcome: 'merged' })
    if (!result.ok) return
    expect(result.promotion).toMatchObject({ destStageId: s.stage.prod, branch: 'promotion/P0001-main', storyIds: [id] })
  })

  it('refuses stages that are not the destination or are not reachable', async () => {
    const s = await newBranchingSetup()
    const hot = await storyIn(s, s.stage.hotfix)
    const qa = await storyIn(s, s.stage.qa)
    // uat has a higher position than hotfix's neighbours but is not reachable from hotfix.
    expect(await runner.start({ projectId: s.project.id, sourceStageId: s.stage.hotfix, destStageId: s.stage.uat, storyIds: [hot] })).toMatchObject({
      ok: false,
      reason: 'invalid_stage',
    })
    // main is reachable from qa, but qa promotes into uat.
    expect(await runner.start({ projectId: s.project.id, sourceStageId: s.stage.qa, destStageId: s.stage.prod, storyIds: [qa] })).toMatchObject({
      ok: false,
      reason: 'invalid_stage',
      stageId: s.stage.prod,
    })
    // A back-promotion goes only into a Lower_Stage: qa does not reach hotfix.
    expect(
      await runner.start({ projectId: s.project.id, sourceStageId: s.stage.hotfix, destStageId: s.stage.qa, storyIds: [hot], backPromotion: true }),
    ).toMatchObject({ ok: false, reason: 'invalid_stage' })
    expect(await storage.promotions.list(s.project.id)).toEqual([])
  })
})
