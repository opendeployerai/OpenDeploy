/**
 * Integration tests for retry and resume in lib/pipeline/promotion-runner.ts
 * (task 12.9, R21.3-R21.7): temporary repositories with isolated Git config and
 * a local identity, MemoryStorage, SampleOrgGateway, and a temp Data_Directory.
 * A conflict is "resolved" the way a user would, in a second checkout of the
 * shared repository, and the promotion is then retried or resumed.
 */

import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createDeploymentService } from '@/lib/deployments/service'
import { createOrgRegistry } from '@/lib/environments/registry'
import { gitRootsFor, runGit, setGitRootsResolver } from '@/lib/git/runner'
import { createInProcessProjectLock, type ProjectLock } from '@/lib/projects/lock'
import { createProjectRegistry } from '@/lib/projects/registry'
import type { LocalProject } from '@/lib/projects/types'
import { setOrgGatewayForTests } from '@/lib/salesforce'
import { SampleOrgGateway } from '@/lib/salesforce/sample-gateway'
import { resetStorageForTests, setStorageForTests } from '@/lib/storage'
import { MemoryStorage } from '@/lib/storage/memory'
import { createPipelineService } from './pipelines'
import { createPromotionRunner, type PromotionRunner } from './promotion-runner'
import type { Pipeline } from './types'
import { createWorktreeManager, promotionWorktreeDir } from './worktree'

const ENV_KEYS = ['HOME', 'USERPROFILE', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'] as const
const savedEnv: Record<string, string | undefined> = {}
const CLASSES = 'force-app/main/default/classes'
const META =
  '<?xml version="1.0" encoding="UTF-8"?>\n<ApexClass xmlns="http://soap.sforce.com/2006/04/metadata"><apiVersion>62.0</apiVersion><status>Active</status></ApexClass>\n'

let base: string
let dataDir: string
let counter = 0
let tmpCounter = 0
let storage: MemoryStorage
let lock: ProjectLock
let runner: PromotionRunner
let warnings: string[]

async function g(cwd: string, args: string[]): Promise<string> {
  const res = await runGit({ args, cwd, class: 'local' }, { allowedRoots: [base] })
  if (!res.ok) throw new Error(`git ${args.join(' ')} failed: ${res.error.message}`)
  return res.stdout.trim()
}

/** Moves a branch the way a user's own Git would; OpenDeployer's runner does not allow update-ref. */
function moveBranch(root: string, branch: string, sha: string): void {
  execFileSync('git', ['update-ref', `refs/heads/${branch}`, sha], { cwd: root, env: process.env })
}

type Setup = { project: LocalProject; pipeline: Pipeline }

/** A VC project on `main` with `dev` and `qa` branches; pipeline dev -> qa -> prod (`main`). */
async function newSetup(): Promise<Setup> {
  const root = path.join(base, `project-${++counter}`)
  await mkdir(path.join(root, CLASSES), { recursive: true })
  await writeFile(path.join(root, 'sfdx-project.json'), '{"packageDirectories":[{"path":"force-app","default":true}]}')
  for (const name of ['A', 'B']) {
    await writeFile(path.join(root, CLASSES, `${name}.cls`), `public class ${name} {}\n`)
    await writeFile(path.join(root, CLASSES, `${name}.cls-meta.xml`), META)
  }
  await g(root, ['init', '-b', 'main'])
  await g(root, ['config', '--local', 'user.name', 'Test User'])
  await g(root, ['config', '--local', 'user.email', 'test@example.com'])
  await g(root, ['add', '--all'])
  await g(root, ['commit', '--message=initial'])
  await g(root, ['branch', 'dev'])
  await g(root, ['branch', 'qa'])
  const project = await storage.projects.create({ mode: 'sample', label: `Project`, root, defaultPackageDir: 'force-app' })
  await storage.projects.setVersionControl(project.id, true)
  const mkEnv = (name: string, orgType: 'sandbox' | 'production') =>
    storage.environments.create({
      username: `sample-${name}@opendeploy.sample`,
      alias: `sample-${name}`,
      label: `${name === 'prod' ? 'Production' : name.toUpperCase()}`,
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

/** A story whose Feature_Branch writes `content` to class `cls` (committed through a throwaway worktree). */
async function newStory({ project, pipeline }: Setup, cls: 'A' | 'B', content: string): Promise<string> {
  const story = await storage.userStories.create({ projectId: project.id, title: `Change ${cls}`, startStageId: pipeline.stages[0].id })
  const branch = `feature/${story.id}`
  await g(project.root, ['branch', branch, 'main'])
  const tmp = path.join(base, `tmp-${++tmpCounter}`)
  await g(project.root, ['worktree', 'add', '--', tmp, branch])
  await writeFile(path.join(tmp, CLASSES, `${cls}.cls`), content)
  await g(tmp, ['add', '--all'])
  await g(tmp, ['commit', `--message=${story.id}: change ${cls}`])
  await g(project.root, ['worktree', 'remove', '--', tmp])
  await storage.userStories.addChanges(project.id, story.id, [`ApexClass:${cls}`])
  return story.id
}

/**
 * Works in a second, detached checkout of the shared repository the way a user
 * would: `act` runs there, then the checkout is removed and the new commit's
 * sha is returned. No branch moves.
 */
async function inSecondCheckout(root: string, from: string, act: (dir: string) => Promise<void>): Promise<string> {
  const tmp = path.join(base, `second-${++tmpCounter}`)
  await g(root, ['worktree', 'add', '--detach', '--', tmp, from])
  await act(tmp)
  const sha = await g(tmp, ['rev-parse', 'HEAD'])
  await g(root, ['worktree', 'remove', '--', tmp])
  return sha
}

/** Resolves a conflict with a story by keeping the Promotion_Branch's side, as a merge commit. */
const resolveKeepingPromotion = (s: Setup, branch: string, storyId: string) =>
  inSecondCheckout(s.project.root, branch, async (dir) => {
    await g(dir, ['merge', '--no-ff', '-s', 'ours', '-m', `resolve ${storyId}`, `feature/${storyId}`])
  })

const startInput = (s: Setup, storyIds: string[]) => ({
  projectId: s.project.id,
  sourceStageId: s.pipeline.stages[0].id,
  destStageId: s.pipeline.stages[1].id,
  storyIds,
})

/** Stories one and two conflict on A.cls; three changes B.cls. Starts the promotion, which stops at `conflict` on two. */
async function conflicted(s: Setup) {
  const one = await newStory(s, 'A', 'public class A { /* one */ }\n')
  const two = await newStory(s, 'A', 'public class A { /* two */ }\n')
  const three = await newStory(s, 'B', 'public class B { /* three */ }\n')
  const started = await runner.start(startInput(s, [one, two, three]))
  if (!started.ok || started.outcome !== 'blocked') throw new Error(`expected a conflict: ${JSON.stringify(started)}`)
  return { one, two, three, promotion: started.promotion, firstRun: started.run }
}

beforeAll(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'opendeploy-promotion-retry-')))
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
  dataDir = path.join(base, `data-${++counter}`)
  await mkdir(dataDir)
  storage = new MemoryStorage()
  setStorageForTests(storage)
  lock = createInProcessProjectLock()
  warnings = []
  const gateway = new SampleOrgGateway()
  setOrgGatewayForTests(gateway)
  setGitRootsResolver(() => gitRootsFor(storage, dataDir))
  const orgs = createOrgRegistry({ storage: () => storage, gateway: async () => gateway, mode: () => 'sample' })
  const projects = createProjectRegistry({ storage: () => storage, mode: () => 'sample', dataDir: () => dataDir })
  const service = createDeploymentService({
    storage: () => storage,
    gateway: async () => gateway,
    registry: () => orgs,
    mode: () => 'sample',
    dataDir: () => dataDir,
    projects: () => projects,
  })
  runner = createPromotionRunner({
    storage: () => storage,
    lock: () => lock,
    worktrees: () => createWorktreeManager({ storage: () => storage, dataDir: () => dataDir }),
    deployments: () => service,
    gateway: async () => gateway,
    warn: (message) => void warnings.push(message),
    pipelines: () =>
      createPipelineService({ storage: () => storage, lock: () => lock, listOrgs: async () => (await orgs.listOrgs()).orgs }),
  })
})

afterEach(() => {
  setOrgGatewayForTests(null)
  resetStorageForTests()
})

// Each test runs dozens of real Git commands, which is slow on Windows.
describe('retry (R21.3-R21.7)', { timeout: 120_000 }, () => {
  it('after the conflict is resolved in a second checkout, opens a new run, merges only the branches not yet contained, and continues to validation', async () => {
    const s = await newSetup()
    const { one, two, three, promotion, firstRun } = await conflicted(s)
    moveBranch(s.project.root, promotion.branch, await resolveKeepingPromotion(s, promotion.branch, two))
    const userBranch = await g(s.project.root, ['branch', '--show-current'])

    const result = await runner.retry(s.project.id, promotion.id)
    expect(result).toMatchObject({ ok: true, outcome: 'continued', conflicts: [], promotion: { state: 'validating' } })
    if (!result.ok) return

    // A new run was opened; the blocked one is kept as history (R21.3, R15.6).
    expect(result.run.id).not.toBe(firstRun.id)
    const history = await storage.pipelineRuns.listForPromotion(s.project.id, promotion.id)
    expect(history.map((r) => r.status)).toEqual(['running', 'blocked'])

    // One and two were already ancestors and are skipped; only three is merged (R21.5).
    expect(result.run.mergeResults).toEqual([
      { storyId: one, result: 'already_contained' },
      { storyId: two, result: 'already_contained' },
      { storyId: three, result: 'merged' },
    ])
    const wt = promotionWorktreeDir(dataDir, s.project.id, promotion.id)
    expect(await readFile(path.join(wt, CLASSES, 'B.cls'), 'utf8')).toContain('three')
    expect(await readFile(path.join(wt, CLASSES, 'A.cls'), 'utf8')).toContain('one')
    expect(await g(wt, ['status', '--porcelain'])).toBe('')

    // Validation started on the promotion deployment (R21.6), and the user's checkout never moved (R14.12).
    expect((await storage.promotions.get(s.project.id, promotion.id))?.deploymentId).toBeTruthy()
    expect(await g(s.project.root, ['branch', '--show-current'])).toBe(userBranch)
    expect(await g(s.project.root, ['status', '--porcelain'])).toBe('')
  })

  it('opens another blocked run and stays in conflict when the conflict is not resolved', async () => {
    const s = await newSetup()
    const { two, promotion } = await conflicted(s)
    const result = await runner.retry(s.project.id, promotion.id)
    expect(result).toMatchObject({ ok: true, outcome: 'blocked', promotion: { state: 'conflict' }, run: { status: 'blocked' } })
    if (!result.ok) return
    expect(result.conflicts).toEqual([{ storyId: two, files: [`${CLASSES}/A.cls`] }])
    expect(await storage.pipelineRuns.listForPromotion(s.project.id, promotion.id)).toHaveLength(2)
  })

  it('rejects a promotion that is not in conflict and an unknown one', async () => {
    const s = await newSetup()
    const story = await newStory(s, 'B', 'public class B { /* x */ }\n')
    const started = await runner.start(startInput(s, [story]))
    expect(started).toMatchObject({ ok: true, outcome: 'merged' })
    expect(await runner.retry(s.project.id, 'P0001')).toMatchObject({ ok: false, reason: 'wrong_state', state: 'merged' })
    expect(await runner.retry(s.project.id, 'P0099')).toMatchObject({ ok: false, reason: 'promotion_unknown' })
    expect(await runner.retry('nope', 'P0001')).toMatchObject({ ok: false, reason: 'project_unknown' })
  })

  describe('with a Remote', () => {
    async function withRemote(s: Setup): Promise<string> {
      const bare = path.join(base, `remote-${counter}.git`)
      await mkdir(bare)
      await g(bare, ['init', '--bare', '-b', 'main'])
      await g(s.project.root, ['remote', 'add', 'origin', bare])
      return bare
    }

    it('fast-forwards the Promotion_Branch from the Remote copy, where the conflict was resolved, then continues', async () => {
      const s = await newSetup()
      const bare = await withRemote(s)
      const { two, promotion } = await conflicted(s)
      const resolved = await resolveKeepingPromotion(s, promotion.branch, two)
      await g(s.project.root, ['push', 'origin', `${resolved}:refs/heads/${promotion.branch}`])
      // The local Promotion_Branch has not moved yet.
      expect(await g(s.project.root, ['rev-parse', promotion.branch])).not.toBe(resolved)

      const result = await runner.retry(s.project.id, promotion.id)
      expect(result).toMatchObject({ ok: true, outcome: 'continued', promotion: { state: 'validating' } })
      // The local branch took the Remote's commit and the retry's own merge went on top of it.
      await g(s.project.root, ['merge-base', '--is-ancestor', resolved, promotion.branch])
      expect(await g(bare, ['rev-parse', '--verify', `refs/heads/${promotion.branch}`])).toBe(
        await g(s.project.root, ['rev-parse', promotion.branch]),
      )
    })

    it('blocks the retry when the local and Remote Promotion_Branch have diverged (R21.7)', async () => {
      const s = await newSetup()
      await withRemote(s)
      const { promotion } = await conflicted(s)
      const commitFile = (file: string, text: string) => (dir: string) =>
        writeFile(path.join(dir, file), text).then(async () => {
          await g(dir, ['add', '--all'])
          await g(dir, ['commit', `--message=${file}`])
        })
      const remoteSide = await inSecondCheckout(s.project.root, promotion.branch, commitFile('remote.txt', 'remote\n'))
      const localSide = await inSecondCheckout(s.project.root, promotion.branch, commitFile('local.txt', 'local\n'))
      await g(s.project.root, ['push', 'origin', `${remoteSide}:refs/heads/${promotion.branch}`])
      moveBranch(s.project.root, promotion.branch, localSide)

      const result = await runner.retry(s.project.id, promotion.id)
      expect(result).toMatchObject({ ok: true, outcome: 'diverged', promotion: { state: 'conflict' }, run: { status: 'blocked' } })
      const logs = result.ok ? await storage.pipelineRuns.logs(result.run.id) : []
      expect(logs.some((l) => l.message.includes('diverged'))).toBe(true)
      // Nothing was changed: the local branch is where the user left it.
      expect(await g(s.project.root, ['rev-parse', promotion.branch])).toBe(localSide)
    })
  })
})

describe('resumeAll', { timeout: 120_000 }, () => {
  it('repeats the merges of a promotion interrupted in merging, skipping branches already contained', async () => {
    const s = await newSetup()
    const { one, two, three, promotion } = await conflicted(s)
    const sha = await resolveKeepingPromotion(s, promotion.branch, two)
    moveBranch(s.project.root, promotion.branch, sha)
    // A crash during a retry leaves the promotion in `merging` with the old run blocked.
    await storage.promotions.setState(s.project.id, promotion.id, 'merging')

    await runner.resumeAll()

    expect((await storage.promotions.get(s.project.id, promotion.id))?.state).toBe('merged')
    const [latest] = await storage.pipelineRuns.listForPromotion(s.project.id, promotion.id)
    expect(latest.status).toBe('running')
    expect(latest.mergeResults).toEqual([
      { storyId: one, result: 'already_contained' },
      { storyId: two, result: 'already_contained' },
      { storyId: three, result: 'merged' },
    ])
    expect(warnings).toEqual([])
  })

  it('leaves a promotion waiting on the user alone', async () => {
    const s = await newSetup()
    const { promotion } = await conflicted(s)
    await runner.resumeAll()
    expect((await storage.promotions.get(s.project.id, promotion.id))?.state).toBe('conflict')
    expect(await storage.pipelineRuns.listForPromotion(s.project.id, promotion.id)).toHaveLength(1)
  })

  it('fails a promotion that never got its branch, freeing the active slot', async () => {
    const t = await newSetup()
    const story = await newStory(t, 'B', 'public class B { /* x */ }\n')
    const stuck = await storage.promotions.create({
      projectId: t.project.id,
      sourceStageId: t.pipeline.stages[0].id,
      destStageId: t.pipeline.stages[1].id,
      storyIds: [story],
      isBackPromotion: false,
      destEnvBranch: 'qa',
    })
    expect(stuck.state).toBe('created')
    await runner.resumeAll()
    expect((await storage.promotions.get(t.project.id, stuck.id))?.state).toBe('failed')
  })
})
