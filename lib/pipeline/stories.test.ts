/**
 * Tests for lib/pipeline/stories.ts: pure helpers, plus integration tests of
 * `create` against real Git repositories in a temp folder. Git's global and
 * system config are isolated (temp HOME, GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM)
 * and each repository gets a local identity.
 */

import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { runGit, setGitRootsResolver } from '@/lib/git/runner'
import { createInProcessProjectLock, type ProjectLock } from '@/lib/projects/lock'
import type { LocalProject } from '@/lib/projects/types'
import type { Storage } from '@/lib/storage'
import { MemoryStorage } from '@/lib/storage/memory'
import { createStoryService, nextStoryId, STORY_TITLE_MAX, validateStoryTitle } from './stories'
import type { Pipeline } from './types'

const ENV_KEYS = ['HOME', 'USERPROFILE', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'] as const
const savedEnv: Record<string, string | undefined> = {}

let base: string
let counter = 0
let storage: MemoryStorage
let lock: ProjectLock

function service(store: Storage = storage) {
  return createStoryService({ storage: () => store, lock: () => lock })
}

async function g(cwd: string, args: string[]): Promise<string> {
  const res = await runGit({ args, cwd, class: 'local' }, { allowedRoots: [base] })
  if (!res.ok) throw new Error(`git ${args.join(' ')} failed: ${res.error.message}`)
  return res.stdout.trim()
}

/** A VC-enabled project whose repo has `main` (one commit unless `commit: false`) and `int`, checked out on `int`. */
async function newProject(opts: { commit?: boolean; mainBranch?: string } = {}): Promise<LocalProject> {
  const root = path.join(base, `project-${++counter}`)
  await mkdir(root, { recursive: true })
  await writeFile(path.join(root, 'sfdx-project.json'), '{"packageDirectories":[{"path":"force-app","default":true}]}')
  await g(root, ['init', '-b', opts.mainBranch ?? 'main'])
  await g(root, ['config', '--local', 'user.name', 'Test User'])
  await g(root, ['config', '--local', 'user.email', 'test@example.com'])
  if (opts.commit !== false) {
    await g(root, ['add', '--all'])
    await g(root, ['commit', '--message=initial'])
    await g(root, ['switch', '-c', 'int'])
    await writeFile(path.join(root, 'int.txt'), 'int only\n')
    await g(root, ['add', '--all'])
    await g(root, ['commit', '--message=int work'])
  }
  const project = await storage.projects.create({
    mode: 'cli',
    label: `Project ${counter}`,
    root,
    defaultPackageDir: 'force-app',
  })
  await storage.projects.setVersionControl(project.id, true)
  return { ...project, versionControl: true }
}

async function withPipeline(project: LocalProject): Promise<Pipeline> {
  return storage.pipelines.save({
    projectId: project.id,
    mainBranch: 'main',
    stages: [
      { environmentId: 'env-int', envBranch: 'int' },
      { environmentId: 'env-prod', envBranch: 'main' },
    ],
  })
}

beforeAll(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'opendeploy-stories-')))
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
})

beforeEach(() => {
  storage = new MemoryStorage()
  lock = createInProcessProjectLock()
})

describe('validateStoryTitle (R19.2)', () => {
  it('accepts 1–80 trimmed characters and returns the trimmed title', () => {
    expect(validateStoryTitle('  Add login  ')).toEqual({ ok: true, title: 'Add login' })
    expect(validateStoryTitle('x'.repeat(STORY_TITLE_MAX))).toMatchObject({ ok: true })
  })

  it('names the broken rule', () => {
    expect(validateStoryTitle('')).toMatchObject({ ok: false, reason: 'invalid_title', rule: 'empty' })
    expect(validateStoryTitle('   ')).toMatchObject({ ok: false, reason: 'invalid_title', rule: 'empty' })
    const long = validateStoryTitle('x'.repeat(STORY_TITLE_MAX + 1))
    expect(long).toMatchObject({ ok: false, reason: 'invalid_title', rule: 'too_long' })
    expect(long.ok ? '' : long.message).toContain('80')
  })
})

describe('nextStoryId (R19.1)', () => {
  it('is one more than the highest existing id', () => {
    expect(nextStoryId([])).toBe('US-0001')
    expect(nextStoryId(['US-0001', 'US-0007', 'US-0003'])).toBe('US-0008')
    expect(nextStoryId(['US-9999'])).toBe('US-10000')
  })
})

describe('create rejections', () => {
  it('rejects a bad title before anything else', async () => {
    const project = await newProject()
    await withPipeline(project)
    expect(await service().create({ projectId: project.id, title: ' ' })).toMatchObject({ reason: 'invalid_title' })
    expect(await storage.userStories.list(project.id)).toEqual([])
  })

  it('rejects an unknown project, VC off, and a project without a pipeline', async () => {
    expect(await service().create({ projectId: 'nope', title: 'T' })).toMatchObject({ reason: 'project_unknown' })
    const project = await newProject()
    expect(await service().create({ projectId: project.id, title: 'T' })).toMatchObject({ reason: 'no_pipeline' })
    await storage.projects.setVersionControl(project.id, false)
    expect(await service().create({ projectId: project.id, title: 'T' })).toMatchObject({ reason: 'vc_off' })
  })

  it('rejects when the Main_Branch is unborn or missing (R19.4)', async () => {
    const unborn = await newProject({ commit: false })
    await withPipeline(unborn)
    const res = await service().create({ projectId: unborn.id, title: 'T' })
    expect(res).toMatchObject({ ok: false, reason: 'main_missing_commit' })
    expect('message' in res ? res.message : '').toContain('at least one commit')

    const missing = await newProject({ mainBranch: 'trunk' })
    await withPipeline(missing) // pipeline says `main`, repo only has `trunk` and `int`
    expect(await service().create({ projectId: missing.id, title: 'T' })).toMatchObject({ reason: 'main_missing_commit' })
    expect(await storage.userStories.list(missing.id)).toEqual([])
  })

  it('rejects a start stage outside the pipeline', async () => {
    const project = await newProject()
    await withPipeline(project)
    expect(await service().create({ projectId: project.id, title: 'T', startStageId: 'other' })).toMatchObject({
      reason: 'invalid_stage',
    })
  })

  it('reports project_busy while the Project_Lock is held', async () => {
    const project = await newProject()
    await withPipeline(project)
    const held = await lock.acquire(project.id, 'git.commit')
    expect(await service().create({ projectId: project.id, title: 'T' })).toMatchObject({
      ok: false,
      reason: 'project_busy',
      heldBy: { operation: 'git.commit' },
    })
    if (held.ok) await held.release()
    expect(await storage.userStories.list(project.id)).toEqual([])
  })
})

describe('create (R19.1, R19.3)', () => {
  it('stores sequenced stories and branches each from the Main_Branch tip without switching', async () => {
    const project = await newProject()
    const pipeline = await withPipeline(project)
    const mainTip = await g(project.root, ['rev-parse', 'main'])
    await writeFile(path.join(project.root, 'dirty.txt'), 'uncommitted\n') // a dirty tree does not block creation

    const first = await service().create({ projectId: project.id, title: '  Add login  ' })
    expect(first).toMatchObject({
      ok: true,
      story: { id: 'US-0001', projectId: project.id, title: 'Add login', startStageId: pipeline.stages[0].id, changeList: [] },
    })
    const second = await service().create({ projectId: project.id, title: 'Fix', startStageId: pipeline.stages[1].id })
    expect(second).toMatchObject({ ok: true, story: { id: 'US-0002', startStageId: pipeline.stages[1].id } })

    expect(await g(project.root, ['rev-parse', 'feature/US-0001'])).toBe(mainTip)
    expect(await g(project.root, ['rev-parse', 'feature/US-0002'])).toBe(mainTip)
    expect(await g(project.root, ['branch', '--show-current'])).toBe('int')
    expect((await service().list(project.id)).map((s) => s.id)).toEqual(['US-0001', 'US-0002'])
  })

  it('sequences ids per project', async () => {
    const a = await newProject()
    const b = await newProject()
    await withPipeline(a)
    await withPipeline(b)
    await service().create({ projectId: a.id, title: 'A1' })
    await service().create({ projectId: a.id, title: 'A2' })
    expect(await service().create({ projectId: b.id, title: 'B1' })).toMatchObject({ story: { id: 'US-0001' } })
  })
})

describe('create when the branch and story get out of step', () => {
  it('adopts a leftover feature branch that still points at the Main_Branch tip', async () => {
    const project = await newProject()
    await withPipeline(project)
    await g(project.root, ['branch', 'feature/US-0001', 'main'])
    expect(await service().create({ projectId: project.id, title: 'T' })).toMatchObject({ ok: true, story: { id: 'US-0001' } })
  })

  it('refuses a leftover feature branch that has moved, and stores nothing', async () => {
    const project = await newProject()
    await withPipeline(project)
    await g(project.root, ['branch', 'feature/US-0001', 'int'])
    expect(await service().create({ projectId: project.id, title: 'T' })).toMatchObject({ ok: false, reason: 'branch_exists' })
    expect(await storage.userStories.list(project.id)).toEqual([])
    expect(await g(project.root, ['rev-parse', 'feature/US-0001'])).toBe(await g(project.root, ['rev-parse', 'int']))
  })

  it('removes the new branch when the story cannot be stored', async () => {
    const project = await newProject()
    await withPipeline(project)
    await g(project.root, ['switch', 'main']) // `branch -d` deletes a branch merged into HEAD
    const failing: Storage = Object.create(storage)
    Object.defineProperty(failing, 'userStories', {
      value: { ...storage.userStories, create: async () => Promise.reject(new Error('disk full')) },
    })
    const res = await service(failing).create({ projectId: project.id, title: 'T' })
    expect(res).toMatchObject({ ok: false, reason: 'git_error' })
    expect('message' in res ? res.message : '').toContain('disk full')
    expect(await g(project.root, ['branch', '--list', 'feature/*'])).toBe('')
  })
})
