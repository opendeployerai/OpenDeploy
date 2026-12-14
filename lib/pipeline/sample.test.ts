/**
 * Examples for the sample-mode Git seeding (lib/pipeline/sample.ts, R16.1-R16.3, R16.5)
 * against real Git in a temp Data_Directory. Git's global and system config are
 * isolated (temp HOME, GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM).
 */

import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { runGit, setGitRootsResolver } from '@/lib/git/runner'
import { createInProcessProjectLock, type ProjectLock } from '@/lib/projects/lock'
import { MemoryStorage } from '@/lib/storage/memory'
import { GIT_REQUIRED_MESSAGE, SAMPLE_GIT_FOLDER, SAMPLE_STAGES, SAMPLE_STORIES, seedSampleGit } from './sample'

const ENV_KEYS = ['HOME', 'USERPROFILE', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'] as const
const savedEnv: Record<string, string | undefined> = {}

let base: string
let dataDir: string
let counter = 0
let storage: MemoryStorage
let lock: ProjectLock

const deps = (mode: 'sample' | 'cli' = 'sample') => ({ storage: () => storage, mode: () => mode, dataDir: () => dataDir, lock: () => lock })

async function g(cwd: string, args: string[]): Promise<string> {
  const res = await runGit({ args, cwd, class: 'local' }, { allowedRoots: [base] })
  if (!res.ok) throw new Error(`git ${args.join(' ')} failed: ${res.error.message}`)
  return res.stdout.trim()
}

beforeAll(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'opendeploy-sample-')))
  const home = path.join(base, 'home')
  await mkdir(home)
  await writeFile(path.join(home, '.gitconfig'), '')
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key]
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.GIT_CONFIG_GLOBAL = path.join(home, '.gitconfig')
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  setGitRootsResolver(async () => [base])
})

afterAll(async () => {
  setGitRootsResolver(null)
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}, 60_000)

beforeEach(async () => {
  storage = new MemoryStorage()
  lock = createInProcessProjectLock()
  dataDir = path.join(base, `data-${++counter}`)
  await mkdir(dataDir)
})

describe('seedSampleGit', () => {
  it('seeds the repository, bare Remote, branches, stories, and pipeline (R16.1-R16.3)', async () => {
    const result = await seedSampleGit(deps())
    expect(result.status).toBe('seeded')
    if (result.status !== 'seeded') return

    const [project] = await storage.projects.list({ mode: 'sample' })
    expect(project.id).toBe(result.projectId)
    expect(project.versionControl).toBe(true)
    expect(project.root).toBe(await realpath(path.join(dataDir, SAMPLE_GIT_FOLDER, 'project')))

    const remote = path.join(dataDir, SAMPLE_GIT_FOLDER, 'remote.git')
    expect(existsSync(path.join(remote, 'HEAD'))).toBe(true)
    expect(await g(project.root, ['remote', 'get-url', 'origin'])).toMatch(/^file:\/\//)

    const local = (await g(project.root, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])).split('\n')
    const remoteHeads = (await g(remote, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])).split('\n')
    for (const stage of SAMPLE_STAGES) {
      expect(local).toContain(stage.branch)
      expect(remoteHeads).toContain(stage.branch)
    }

    // The five sample orgs are saved as Environments (mcp-server Implementation check 1, R26.1, R26.2).
    const envs = await storage.environments.list()
    expect(envs.map((e) => [e.label, e.alias, e.orgType, e.mode])).toEqual([
      ['Dev', 'sample-dev', 'sandbox', 'sample'],
      ['QA', 'sample-qa', 'sandbox', 'sample'],
      ['UAT', 'sample-uat', 'sandbox', 'sample'],
      ['Hotfix', 'sample-hotfix', 'sandbox', 'sample'],
      ['Production', 'sample-prod', 'production', 'sample'],
    ])

    const pipeline = await storage.pipelines.get(project.id)
    expect(pipeline?.stages.map((s) => s.envBranch)).toEqual(SAMPLE_STAGES.map((s) => s.branch))
    expect(pipeline?.stages.map((s) => s.environmentId)).toEqual(envs.map((e) => e.id))
    // The branching shape (R15.1): Dev → QA → UAT → Production, and Hotfix → Production.
    const branchOf = new Map(pipeline!.stages.map((s) => [s.id, s.envBranch]))
    expect(
      pipeline?.stages.map((s) => [s.envBranch, s.stageType, s.destinationStageId && branchOf.get(s.destinationStageId)]),
    ).toEqual([
      ['dev1', 'build', 'int'],
      ['int', 'build', 'uat'],
      ['uat', 'test', 'main'],
      ['hotfix', 'test', 'main'],
      ['main', 'production', null],
    ])
    const stories = await storage.userStories.list(project.id)
    expect(stories.map((s) => s.title)).toEqual(SAMPLE_STORIES.map((s) => s.title))
    for (const [index, story] of stories.entries()) {
      expect(story.changeList.slice().sort()).toEqual([...SAMPLE_STORIES[index].changeIds].sort())
      expect(local).toContain(`feature/${story.id}`)
      expect(remoteHeads).toContain(`feature/${story.id}`)
    }
    expect(await g(project.root, ['branch', '--show-current'])).toBe('main')
    expect(await g(project.root, ['status', '--porcelain'])).toBe('')
  }, 120_000)

  it('changes nothing on a second run', async () => {
    const first = await seedSampleGit(deps())
    expect(first.status).toBe('seeded')
    const [project] = await storage.projects.list({ mode: 'sample' })
    const refs = () => g(project.root, ['for-each-ref', '--format=%(refname) %(objectname)'])
    const before = await refs()
    const storiesBefore = await storage.userStories.list(project.id)

    const second = await seedSampleGit(deps())

    expect(second).toEqual({ status: 'unchanged', projectId: project.id })
    expect(await refs()).toBe(before)
    expect(await storage.userStories.list(project.id)).toEqual(storiesBefore)
    expect(await storage.projects.list({ mode: 'sample' })).toHaveLength(1)
  }, 120_000)

  it('upgrades the linear sample pipeline of an earlier seed to the branching one (R15.1)', async () => {
    const first = await seedSampleGit(deps())
    expect(first.status).toBe('seeded')
    const [project] = await storage.projects.list({ mode: 'sample' })
    const seeded = (await storage.pipelines.get(project.id))!
    const legacy = seeded.stages.filter((s) => s.envBranch !== 'hotfix')
    await storage.pipelines.save({
      projectId: project.id,
      mainBranch: 'main',
      stages: legacy.map((s) => ({ environmentId: s.environmentId, envBranch: s.envBranch })),
    })
    expect((await storage.pipelines.get(project.id))?.stages.map((s) => s.envBranch)).toEqual(['dev1', 'int', 'uat', 'main'])

    expect((await seedSampleGit(deps())).status).toBe('seeded')
    const upgraded = await storage.pipelines.get(project.id)
    expect(upgraded?.stages.map((s) => [s.envBranch, s.stageType])).toEqual(SAMPLE_STAGES.map((s) => [s.branch, s.stageType]))
  }, 120_000)

  it('does nothing in cli mode', async () => {
    const result = await seedSampleGit(deps('cli'))
    expect(result).toEqual({ status: 'skipped', reason: 'not_sample_mode' })
    expect(existsSync(path.join(dataDir, SAMPLE_GIT_FOLDER))).toBe(false)
    expect(await storage.projects.list({ mode: 'cli' })).toEqual([])
  })

  it('reports git_required and seeds nothing when Git is missing (R16.5)', async () => {
    const result = await seedSampleGit({ ...deps(), gitInstalled: () => false })
    expect(result).toEqual({ status: 'git_required', message: GIT_REQUIRED_MESSAGE })
    expect(existsSync(path.join(dataDir, SAMPLE_GIT_FOLDER))).toBe(false)
    expect(await storage.projects.list({ mode: 'sample' })).toEqual([])
    expect(await storage.environments.list()).toEqual([])
  })
})
