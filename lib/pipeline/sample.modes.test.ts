/**
 * Sample-mode examples (R16.4-R16.7): file:// remotes only in sample mode, Git missing
 * keeps org flows working, lists are separated by mode, and no `sf` process starts.
 * Real Git in a temp Data_Directory with isolated global/system Git config.
 */

import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const sfCalls = vi.hoisted(() => ({ count: 0 }))

vi.mock('@/lib/salesforce/cli-runner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/salesforce/cli-runner')>()
  return {
    ...actual,
    runSf: (...args: Parameters<typeof actual.runSf>) => {
      sfCalls.count++
      return actual.runSf(...args)
    },
  }
})

import { createOrgRegistry } from '@/lib/environments/registry'
import { validateRemoteUrl } from '@/lib/git/refs'
import { setGitRootsResolver } from '@/lib/git/runner'
import { createInProcessProjectLock, type ProjectLock } from '@/lib/projects/lock'
import { SampleOrgGateway } from '@/lib/salesforce/sample-gateway'
import { MemoryStorage } from '@/lib/storage/memory'
import { GIT_REQUIRED_MESSAGE, SAMPLE_GIT_FOLDER, SAMPLE_STAGES, SAMPLE_STORIES, seedSampleGit } from './sample'
import { createPipelineService } from './pipelines'
import { createStoryService } from './stories'

const ENV_KEYS = ['HOME', 'USERPROFILE', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'] as const
const savedEnv: Record<string, string | undefined> = {}

let base: string
let dataDir: string
let counter = 0
let storage: MemoryStorage
let lock: ProjectLock

const deps = (mode: 'sample' | 'cli' = 'sample') => ({ storage: () => storage, mode: () => mode, dataDir: () => dataDir, lock: () => lock })

beforeAll(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'opendeploy-sample-modes-')))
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
  sfCalls.count = 0
})

describe('file:// remotes', () => {
  it('are allowed only where the caller opts in (sample mode)', () => {
    const url = pathToFileURL(path.join(base, 'remote.git')).href
    expect(validateRemoteUrl(url, { allowFile: true }).ok).toBe(true)
    expect(validateRemoteUrl(url, { allowFile: false }).ok).toBe(false)
  })

  it('are never configured when seeding is skipped in cli mode', async () => {
    expect(await seedSampleGit(deps('cli'))).toEqual({ status: 'skipped', reason: 'not_sample_mode' })
    expect(await storage.projects.list({ mode: 'cli' })).toEqual([])
    expect(await storage.projects.list({ mode: 'sample' })).toEqual([])
  })
})

describe('Git missing in sample mode (R16.5)', () => {
  it('reports git_required while sample org and Environment flows keep working', async () => {
    const result = await seedSampleGit({ ...deps(), gitInstalled: () => false })
    expect(result).toEqual({ status: 'git_required', message: GIT_REQUIRED_MESSAGE })

    const gateway = new SampleOrgGateway()
    const orgs = await gateway.listOrgs()
    expect(orgs.length).toBeGreaterThan(1)
    const registry = createOrgRegistry({ storage: () => storage, gateway: async () => gateway, mode: () => 'sample' })
    const saved = await registry.save({ username: orgs[0].username, label: 'Dev' })
    expect(saved.ok).toBe(true)
    expect(await registry.listEnvironments()).toHaveLength(1)
    expect(sfCalls.count).toBe(0)
  })
})

describe('sample seeding with mode isolation and no sf (R16.1, R16.6, R16.7)', () => {
  it('lists sample projects, stories, and pipeline only in sample mode and starts no sf process', async () => {
    const cliProject = await storage.projects.create({
      mode: 'cli',
      label: 'Real project',
      root: path.join(base, 'cli-root'),
      defaultPackageDir: 'force-app',
    })

    const seeded = await seedSampleGit(deps())
    expect(seeded.status).toBe('seeded')
    if (seeded.status !== 'seeded') return

    const sample = await storage.projects.list({ mode: 'sample' })
    const cli = await storage.projects.list({ mode: 'cli' })
    expect(sample.map((p) => p.id)).toEqual([seeded.projectId])
    expect(cli.map((p) => p.id)).toEqual([cliProject.id])

    const pipelines = createPipelineService({ storage: () => storage, lock: () => lock, listOrgs: () => new SampleOrgGateway().listOrgs() })
    const stories = createStoryService({ storage: () => storage, lock: () => lock })
    expect((await pipelines.get(seeded.projectId))?.stages.map((s) => s.envBranch)).toEqual(SAMPLE_STAGES.map((s) => s.branch))
    expect((await stories.list(seeded.projectId)).map((s) => s.title)).toEqual(SAMPLE_STORIES.map((s) => s.title))
    expect(await pipelines.get(cliProject.id)).toBeFalsy()
    expect(await stories.list(cliProject.id)).toEqual([])

    expect(sfCalls.count).toBe(0)
  }, 120_000)

  it('keeps the sample Git folder under the Data_Directory only', async () => {
    const seeded = await seedSampleGit(deps())
    expect(seeded.status).toBe('seeded')
    const [project] = await storage.projects.list({ mode: 'sample' })
    expect(project.root.startsWith(await realpath(path.join(dataDir, SAMPLE_GIT_FOLDER)))).toBe(true)
  }, 120_000)
})
