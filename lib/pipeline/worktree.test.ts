/**
 * Integration tests for lib/pipeline/worktree.ts in temporary repositories.
 * Git's global and system config are isolated (temp HOME, GIT_CONFIG_GLOBAL,
 * GIT_CONFIG_NOSYSTEM); each repository gets a local identity. The Git_Runner
 * uses `gitRootsFor` over the MemoryStorage and temp Data_Directory, so the
 * amended R8.2 containment (Project_Root or `<dataDir>/worktrees/<projectId>/`)
 * is what these tests exercise.
 */

import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { gitRootsFor, runGit, setGitRootsResolver } from '@/lib/git/runner'
import type { LocalProject } from '@/lib/projects/types'
import { MemoryStorage } from '@/lib/storage/memory'
import {
  createWorktreeManager,
  parseWorktreeList,
  promotionWorktreeDir,
  projectWorktreesDir,
  worktreesRoot,
  WorktreeError,
  type WorktreeManager,
} from './worktree'

const ENV_KEYS = ['HOME', 'USERPROFILE', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'] as const
const savedEnv: Record<string, string | undefined> = {}
const BRANCH = 'promotion/P0001-int'

let base: string
let dataDir: string
let counter = 0
let storage: MemoryStorage
let manager: WorktreeManager

/** A setup git command anywhere under `base`; fails the test when it fails. */
async function g(cwd: string, args: string[]): Promise<string> {
  const res = await runGit({ args, cwd, class: 'local' }, { allowedRoots: [base] })
  if (!res.ok) throw new Error(`git ${args.join(' ')} failed: ${res.error.message}`)
  return res.stdout
}

async function exists(p: string): Promise<boolean> {
  return access(p).then(
    () => true,
    () => false,
  )
}

/** A registered Version_Control project whose `main` has one commit and a `promotion/P0001-int` branch. */
async function newRepoProject(): Promise<LocalProject> {
  const root = path.join(base, `project-${++counter}`)
  await mkdir(path.join(root, 'force-app'), { recursive: true })
  await writeFile(path.join(root, 'sfdx-project.json'), '{"packageDirectories":[{"path":"force-app","default":true}]}')
  await writeFile(path.join(root, 'force-app', 'A.cls'), 'public class A {}\n')
  await g(root, ['init', '-b', 'main'])
  await g(root, ['config', '--local', 'user.name', 'Test User'])
  await g(root, ['config', '--local', 'user.email', 'test@example.com'])
  await g(root, ['add', '--all'])
  await g(root, ['commit', '--message=initial'])
  await g(root, ['branch', BRANCH])
  const project = await storage.projects.create({
    mode: 'cli',
    label: `Project ${counter}`,
    root,
    defaultPackageDir: 'force-app',
  })
  await storage.projects.setVersionControl(project.id, true)
  return { ...project, versionControl: true }
}

async function currentBranch(root: string): Promise<string> {
  return (await g(root, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim()
}

async function listedDirs(root: string): Promise<string[]> {
  const entries = parseWorktreeList(await g(root, ['worktree', 'list', '--porcelain']))
  return Promise.all(entries.map((entry) => realpath(entry.dir).catch(() => path.resolve(entry.dir))))
}

async function newPromotion(projectId: string) {
  return storage.promotions.create({
    projectId,
    sourceStageId: 'stage-dev',
    destStageId: 'stage-int',
    storyIds: ['US-0001'],
    isBackPromotion: false,
    destEnvBranch: 'int',
  })
}

beforeAll(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'opendeploy-worktree-')))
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

beforeEach(() => {
  storage = new MemoryStorage()
  setGitRootsResolver(() => gitRootsFor(storage, dataDir))
  manager = createWorktreeManager({ storage: () => storage, dataDir: () => dataDir })
})

afterAll(async () => {
  setGitRootsResolver(null)
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  await rm(base, { recursive: true, force: true, maxRetries: 3 })
})

describe('add', () => {
  it('creates the worktree under the Data_Directory at the branch, leaving the user checkout unchanged', async () => {
    const project = await newRepoProject()
    const before = await g(project.root, ['status', '--porcelain'])

    const wt = await manager.add(project.id, 'P0001', BRANCH)

    expect(wt.dir).toBe(path.join(dataDir, 'worktrees', project.id, 'P0001'))
    expect(await readFile(path.join(wt.dir, 'force-app', 'A.cls'), 'utf8')).toBe('public class A {}\n')
    expect(await currentBranch(wt.dir)).toBe(BRANCH)
    expect(await listedDirs(project.root)).toContain(wt.dir)
    // R14.12: the Local_User's checkout keeps its branch and its working tree.
    expect(await currentBranch(project.root)).toBe('main')
    expect(await g(project.root, ['status', '--porcelain'])).toBe(before)
  })

  it('rejects bad ids, a bad branch, an unknown project, and an existing folder', async () => {
    const project = await newRepoProject()
    const kind = (p: Promise<unknown>) => p.then(() => 'ok', (e: WorktreeError) => e.kind)
    expect(await kind(manager.add(project.id, '../escape', BRANCH))).toBe('invalid_id')
    expect(await kind(manager.add('..', 'P0001', BRANCH))).toBe('invalid_id')
    expect(await kind(manager.add(project.id, 'P0001', '-x'))).toBe('invalid_branch')
    expect(await kind(manager.add('no-such-project', 'P0001', BRANCH))).toBe('project_unknown')
    expect(await kind(manager.add(project.id, 'P0002', 'promotion/missing'))).toBe('git_failed')
    await manager.add(project.id, 'P0001', BRANCH)
    expect(await kind(manager.add(project.id, 'P0001', BRANCH))).toBe('already_exists')
  })
})

describe('runGit containment (amended R8.2)', () => {
  it("accepts a cwd in the project's worktree folder and rejects the worktrees root and unregistered folders", async () => {
    const project = await newRepoProject()
    const wt = await manager.add(project.id, 'P0001', BRANCH)
    const ok = await runGit({ args: ['status', '--porcelain'], cwd: wt.dir, class: 'local' })
    expect(ok.ok).toBe(true)

    const stranger = path.join(worktreesRoot(dataDir), 'not-registered')
    await mkdir(stranger, { recursive: true })
    for (const cwd of [worktreesRoot(dataDir), stranger, dataDir]) {
      const res = await runGit({ args: ['status'], cwd, class: 'local' })
      expect(res.ok === false && res.error.kind).toBe('bad_cwd')
    }
    await rm(stranger, { recursive: true, force: true })
  })
})

describe('remove', () => {
  it('removes a clean worktree and keeps the branch', async () => {
    const project = await newRepoProject()
    const wt = await manager.add(project.id, 'P0001', BRANCH)
    await manager.remove(project.id, 'P0001')
    expect(await exists(wt.dir)).toBe(false)
    expect(await listedDirs(project.root)).not.toContain(wt.dir)
    expect((await g(project.root, ['branch', '--list', BRANCH])).trim()).toContain(BRANCH)
  })

  it('removes a dirty worktree without --force by deleting the folder and pruning', async () => {
    const project = await newRepoProject()
    const wt = await manager.add(project.id, 'P0001', BRANCH)
    await writeFile(path.join(wt.dir, 'force-app', 'A.cls'), 'changed\n')
    await writeFile(path.join(wt.dir, 'untracked.txt'), 'x')

    await manager.remove(project.id, 'P0001')

    expect(await exists(wt.dir)).toBe(false)
    expect(await listedDirs(project.root)).not.toContain(wt.dir)
    // The branch is free again: it can be checked out in a new worktree.
    await manager.add(project.id, 'P0001', BRANCH)
    expect(await currentBranch(project.root)).toBe('main')
  })

  it('tolerates an already-gone folder', async () => {
    const project = await newRepoProject()
    await expect(manager.remove(project.id, 'P0009')).resolves.toBeUndefined()
  })
})

describe('reuse', () => {
  it('returns a clean, registered worktree as it is', async () => {
    const project = await newRepoProject()
    await writeFile(path.join(project.root, '.git', 'info', 'exclude'), '*.keep\n')
    const wt = await manager.add(project.id, 'P0001', BRANCH)
    await writeFile(path.join(wt.dir, 'marker.keep'), 'ignored') // survives only if not recreated

    const again = await manager.reuse(project.id, 'P0001', BRANCH)

    expect(again).toEqual(wt)
    expect(await exists(path.join(wt.dir, 'marker.keep'))).toBe(true)
  })

  it('recreates a dirty worktree at the branch tip', async () => {
    const project = await newRepoProject()
    const wt = await manager.add(project.id, 'P0001', BRANCH)
    await writeFile(path.join(wt.dir, 'force-app', 'A.cls'), 'half-merged\n')

    await manager.reuse(project.id, 'P0001', BRANCH)

    expect(await readFile(path.join(wt.dir, 'force-app', 'A.cls'), 'utf8')).toBe('public class A {}\n')
    expect(await currentBranch(wt.dir)).toBe(BRANCH)
    expect(await currentBranch(project.root)).toBe('main')
  })

  it('adds the worktree again when its folder was deleted behind Git', async () => {
    const project = await newRepoProject()
    const wt = await manager.add(project.id, 'P0001', BRANCH)
    await rm(wt.dir, { recursive: true, force: true })

    await manager.reuse(project.id, 'P0001', BRANCH)

    expect(await currentBranch(wt.dir)).toBe(BRANCH)
  })
})

describe('pruneAtStartup', () => {
  it('keeps worktrees of non-final promotions and removes orphaned folders', async () => {
    const project = await newRepoProject()
    await g(project.root, ['branch', 'promotion/P0002-int'])
    await g(project.root, ['branch', 'promotion/P0003-int'])

    const done = await newPromotion(project.id) // P0001
    await storage.promotions.setState(project.id, done.id, 'completed')
    const blocked = await newPromotion(project.id) // P0002
    await storage.promotions.setState(project.id, blocked.id, 'blocked_merge')
    const running = await newPromotion(project.id) // P0003, still `created`

    const doneDir = (await manager.add(project.id, done.id, BRANCH)).dir
    const blockedDir = (await manager.add(project.id, blocked.id, 'promotion/P0002-int')).dir
    const runningDir = (await manager.add(project.id, running.id, 'promotion/P0003-int')).dir
    // A crashed run's leftover with no promotion record, and a folder of an unregistered project.
    const strayDir = promotionWorktreeDir(dataDir, project.id, 'P0099')
    await mkdir(strayDir, { recursive: true })
    await writeFile(path.join(strayDir, 'left-over.txt'), 'x')
    const goneProject = projectWorktreesDir(dataDir, 'removed-project')
    await mkdir(path.join(goneProject, 'P0001'), { recursive: true })

    await manager.pruneAtStartup()

    expect(await exists(doneDir)).toBe(false)
    expect(await exists(strayDir)).toBe(false)
    expect(await exists(goneProject)).toBe(false)
    expect(await exists(blockedDir)).toBe(true)
    expect(await exists(runningDir)).toBe(true)
    const listed = await listedDirs(project.root)
    expect(listed).not.toContain(doneDir)
    expect(listed).toEqual(expect.arrayContaining([blockedDir, runningDir]))
    expect(await currentBranch(project.root)).toBe('main')
  })

  it('does nothing when there is no worktrees folder', async () => {
    await newRepoProject()
    const emptyData = path.join(base, 'empty-data')
    const fresh = createWorktreeManager({ storage: () => storage, dataDir: () => emptyData })
    await expect(fresh.pruneAtStartup()).resolves.toBeUndefined()
  })
})

describe('parseWorktreeList', () => {
  it('reads paths and branches, leaving detached worktrees without a branch', () => {
    const out = 'worktree /repo\nHEAD abc\nbranch refs/heads/main\n\nworktree /data/wt/P1\nHEAD def\ndetached\n\n'
    expect(parseWorktreeList(out)).toEqual([
      { dir: '/repo', branch: 'main' },
      { dir: '/data/wt/P1', branch: null },
    ])
  })
})
