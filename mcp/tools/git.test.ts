/**
 * Dispatch tests for the Git tools (R13, R9.5, R4.9, R4.10, R17.5), run on
 * temporary Git repositories with a temporary bare repository as the Remote.
 * Git's global and system config are isolated (temp HOME, GIT_CONFIG_GLOBAL,
 * GIT_CONFIG_NOSYSTEM), so the Local_User's identity is never read and a repo
 * without a local identity has none. Skipped when Git is not installed.
 */
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import * as repo from '@/lib/git/repo'
import { runGit, setGitRootsResolver } from '@/lib/git/runner'
import { createDatabaseProjectLock, type DatabaseProjectLock } from '@/lib/projects/lock'
import { MemoryStorage } from '@/lib/storage/memory'
import type { AgentAccessLevel } from '../access/levels'
import { type DispatchDeps, type DispatchExtra, dispatch, type ToolCallResult } from '../pipeline'
import { createSessionLimiter } from '../rate-limit'
import type { McpServices } from '../services'
import { ANNOTATION_KEYS, type AnyToolDefinition, type ElicitationPort } from '../tool'
import { createGitTools } from './git'
import { TOOL_CATALOG } from './index'

const hasGit = spawnSync('git', ['--version'], { stdio: 'ignore' }).status === 0

const ENV_KEYS = [
  'HOME',
  'USERPROFILE',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_NOSYSTEM',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
  'VSCODE_GIT_ASKPASS_MAIN',
  'VSCODE_GIT_ASKPASS_NODE',
  'VSCODE_GIT_ASKPASS_EXTRA_ARGS',
  'VSCODE_GIT_IPC_HANDLE',
] as const
const savedEnv: Record<string, string | undefined> = {}
const noElicit: ElicitationPort = { supported: false, request: () => Promise.reject(new Error('no elicitation')) }
const TIMEOUT = 60_000

let base: string
let counter = 0
let storage: MemoryStorage
let lock: DatabaseProjectLock
let tools: Map<string, AnyToolDefinition>
let extra: DispatchExtra
let deps: DispatchDeps

/** Runs a setup git command under `base` and fails the test when it fails. */
async function g(cwd: string, args: string[]): Promise<string> {
  const res = await runGit({ args, cwd, class: args[0] === 'clone' || args[0] === 'push' ? 'network' : 'local' }, { allowedRoots: [base] })
  if (!res.ok) throw new Error(`git ${args.join(' ')} failed: ${res.error.message}`)
  return res.stdout
}

async function write(root: string, rel: string, text: string): Promise<void> {
  await mkdir(path.dirname(path.join(root, rel)), { recursive: true })
  await writeFile(path.join(root, rel), text)
}

async function commitAll(root: string, message: string): Promise<void> {
  await g(root, ['add', '--all'])
  await g(root, ['commit', `--message=${message}`])
}

type Project = { id: string; label: string; root: string }

/**
 * A registered project with Version_Control on, one commit on `main`, and the
 * checkout on `feature/work`. Its pipeline uses `uat` and `main` as
 * Environment_Branches.
 */
async function newProject(opts: { identity?: boolean; level?: AgentAccessLevel } = {}): Promise<Project> {
  const root = path.join(base, `project-${++counter}`)
  await mkdir(root)
  await g(root, ['init', '-b', 'main'])
  await g(root, ['config', '--local', 'user.name', 'Test User'])
  await g(root, ['config', '--local', 'user.email', 'test@example.com'])
  await write(root, 'sfdx-project.json', '{}\n')
  await write(root, 'force-app/a.cls', 'one\n')
  await commitAll(root, 'initial')
  await g(root, ['branch', 'uat'])
  await g(root, ['switch', '-c', 'feature/work'])
  if (opts.identity === false) {
    await g(root, ['config', '--local', '--unset', 'user.name'])
    await g(root, ['config', '--local', '--unset', 'user.email'])
  }

  const label = `App ${counter}`
  const project = await storage.projects.create({ mode: 'sample', label, root, defaultPackageDir: 'force-app' })
  await storage.projects.setVersionControl(project.id, true)
  await storage.accessLevels.set('project', project.id, opts.level ?? 'full-with-approval')
  await storage.pipelines.save({
    projectId: project.id,
    mainBranch: 'main',
    stages: [
      { environmentId: 'env-uat', envBranch: 'uat' },
      { environmentId: 'env-prod', envBranch: 'main' },
    ],
  })
  return { id: project.id, label, root }
}

async function newBareRemote(): Promise<string> {
  const remote = path.join(base, `remote-${++counter}.git`)
  await mkdir(remote)
  await g(remote, ['init', '--bare', '-b', 'main'])
  return remote
}

function call(name: string, args: Record<string, unknown>, overrides: Partial<DispatchDeps> = {}): Promise<ToolCallResult> {
  const tool = tools.get(name)
  if (!tool) throw new Error(`no tool ${name}`)
  return dispatch(tool, args, extra, { ...deps, ...overrides })
}

function value<T>(result: ToolCallResult): T {
  expect(result.isError, JSON.stringify(result.structuredContent)).toBeUndefined()
  return result.structuredContent as T
}

function errorOf(result: ToolCallResult) {
  expect(result.isError, JSON.stringify(result.structuredContent)).toBe(true)
  return result.structuredContent as { errorCode: string; message: string; nextAction: string; details?: Record<string, unknown> }
}

async function stagedPaths(root: string): Promise<string[]> {
  const status = await repo.readStatus(root)
  if (!status.ok) throw new Error(status.error.message)
  return status.value.staged.map((f) => f.path)
}

beforeAll(async () => {
  if (!hasGit) return
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'opendeploy-mcp-git-')))
  const home = path.join(base, 'home')
  await mkdir(home)
  await writeFile(path.join(home, '.gitconfig'), '')
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key]
    delete process.env[key]
  }
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.GIT_CONFIG_GLOBAL = path.join(home, '.gitconfig')
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  setGitRootsResolver(async () => [base])
})

afterAll(async () => {
  if (!hasGit) return
  setGitRootsResolver(null)
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

beforeEach(async () => {
  storage = new MemoryStorage()
  await storage.agentSettings.set({ enabled: true })
  lock = createDatabaseProjectLock({ storage: () => storage })
  tools = new Map(createGitTools({ lock: () => lock, mode: () => 'sample' }).map((tool) => [tool.name, tool]))
  const services = { storage, repo } as unknown as McpServices
  extra = {
    session: {
      id: 'session-1',
      transport: 'stdio',
      client: { name: 'test-client', version: '1.0.0' },
      capabilities: undefined,
      limiter: createSessionLimiter({ now: () => Date.now() }),
      elicit: noElicit,
    },
  }
  deps = {
    storage: () => storage,
    mode: () => 'sample',
    services: () => services,
    serviceAvailable: () => true,
    settingsAddress: () => 'http://127.0.0.1:3000/settings/agent',
    outputCheck: 'throw',
    stderr: () => {},
  }
})

describe('catalog', () => {
  const TABLE: Record<string, { category: string; hints: [boolean, boolean, boolean, boolean] }> = {
    get_repository_status: { category: 'read', hints: [true, false, true, false] },
    list_branches: { category: 'read', hints: [true, false, true, false] },
    get_file_diff: { category: 'read', hints: [true, false, true, false] },
    commit_files: { category: 'write-local', hints: [false, true, false, false] },
    create_branch: { category: 'write-local', hints: [false, false, false, false] },
    switch_branch: { category: 'write-local', hints: [false, false, true, false] },
    fetch_remote: { category: 'write-local', hints: [false, false, true, true] },
    pull_branch: { category: 'write-local', hints: [false, true, true, true] },
    push_branch: { category: 'write-remote', hints: [false, true, true, true] },
  }

  it('registers the nine Git tools with the categories and annotations of the catalog table', () => {
    const byName = new Map(TOOL_CATALOG.map((tool) => [tool.name, tool]))
    for (const [name, row] of Object.entries(TABLE)) {
      const tool = byName.get(name)
      expect(tool, name).toBeDefined()
      expect(tool!.group).toBe('git')
      expect(tool!.category).toBe(row.category)
      expect(tool!.needs).toEqual(['git'])
      expect(ANNOTATION_KEYS.map((key) => tool!.annotations[key])).toEqual(row.hints)
      expect(tool!.description).toMatch(/Cannot start an Approval_Request/)
    }
  })

  it('answers not_available when the git area is not wired, before touching Git', async () => {
    const ARGS: Record<string, Record<string, unknown>> = {
      get_file_diff: { path: 'a.cls' },
      commit_files: { paths: ['a.cls'], message: 'm' },
      create_branch: { name: 'feature/x' },
      switch_branch: { branch: 'feature/x' },
    }
    for (const name of Object.keys(TABLE)) {
      const args = { project: 'Nope', ...ARGS[name] }
      const error = errorOf(await call(name, args, { serviceAvailable: (area) => area !== 'git' }))
      expect(error.errorCode, name).toBe('not_available')
      expect(error.details).toMatchObject({ area: 'git' })
    }
  })
})

describe.skipIf(!hasGit)('Git tools on a temporary repository', () => {
  it(
    'reads status and branches, marking Environment_Branches',
    async () => {
      const p = await newProject()
      await write(p.root, 'force-app/a.cls', 'two\n')
      await write(p.root, 'force-app/new.cls', 'new\n')

      const status = value<{ branch: string; staged: unknown[]; changed: { path: string }[]; untracked: string[]; hasCommits: boolean }>(
        await call('get_repository_status', { project: p.label }),
      )
      expect(status.branch).toBe('feature/work')
      expect(status.hasCommits).toBe(true)
      expect(status.changed.map((f) => f.path)).toEqual(['force-app/a.cls'])
      expect(status.untracked).toEqual(['force-app/new.cls'])

      const branches = value<{ current: string; branches: { name: string; environmentBranch: boolean }[] }>(
        await call('list_branches', { project: p.label }),
      )
      expect(branches.current).toBe('feature/work')
      expect(branches.branches.map((b) => [b.name, b.environmentBranch])).toEqual([
        ['feature/work', false],
        ['main', true],
        ['uat', true],
      ])

      const diff = value<{ patch: string; empty: boolean }>(await call('get_file_diff', { project: p.label, path: 'force-app/a.cls' }))
      expect(diff.empty).toBe(false)
      expect(diff.patch).toContain('+two')
      expect(errorOf(await call('get_file_diff', { project: p.label, path: '.env' })).errorCode).toBe('path_not_allowed')
    },
    TIMEOUT,
  )

  it(
    'commits exactly the given paths and leaves other staged and changed files alone',
    async () => {
      const p = await newProject()
      await write(p.root, 'force-app/a.cls', 'two\n')
      await write(p.root, 'force-app/b.cls', 'bee\n')
      await write(p.root, 'force-app/c.cls', 'sea\n')
      await g(p.root, ['add', '--', 'force-app/c.cls']) // staged by the user before the call

      const out = value<{ commit: string; branch: string; files: string[] }>(
        await call('commit_files', { project: p.label, paths: ['force-app/a.cls', 'force-app/b.cls'], message: 'Agent commit' }),
      )
      expect(out.branch).toBe('feature/work')
      expect(out.files).toEqual(['force-app/a.cls', 'force-app/b.cls'])

      const inCommit = (await g(p.root, ['log', '-1', '--name-only', '--format=%s']))
        .split(/\r?\n/)
        .filter((line) => line !== '')
      expect(inCommit).toEqual(['Agent commit', 'force-app/a.cls', 'force-app/b.cls'])
      expect((await g(p.root, ['rev-parse', 'HEAD'])).trim()).toBe(out.commit)
      // The user's staged file stays staged and out of the commit.
      expect(await stagedPaths(p.root)).toEqual(['force-app/c.cls'])
    },
    TIMEOUT,
  )

  it(
    'refuses paths outside the project, protected files, folders, and files without changes',
    async () => {
      const p = await newProject()
      await write(p.root, '.env', 'SECRET=1\n')
      const outside = errorOf(await call('commit_files', { project: p.label, paths: ['../elsewhere.txt'], message: 'm' }))
      expect(outside.errorCode).toBe('path_not_allowed')
      expect(errorOf(await call('commit_files', { project: p.label, paths: ['.env'], message: 'm' })).errorCode).toBe('path_not_allowed')
      const folder = errorOf(await call('commit_files', { project: p.label, paths: ['force-app'], message: 'm' }))
      expect(folder.errorCode).toBe('invalid_input')
      expect(folder.details).toMatchObject({ fields: ['paths.0'] })
      expect(errorOf(await call('commit_files', { project: p.label, paths: ['force-app/a.cls'], message: 'm' })).errorCode).toBe('invalid_input')
      expect(await stagedPaths(p.root)).toEqual([])
    },
    TIMEOUT,
  )

  it(
    'refuses a commit with git_identity_missing when no identity is set, staging nothing',
    async () => {
      const p = await newProject({ identity: false })
      await write(p.root, 'force-app/a.cls', 'two\n')
      const error = errorOf(await call('commit_files', { project: p.label, paths: ['force-app/a.cls'], message: 'm' }))
      expect(error.errorCode).toBe('git_identity_missing')
      expect(error.details).toMatchObject({ missing: ['name', 'email'] })
      expect(error.nextAction).toContain('OpenDeployer')
      expect(await stagedPaths(p.root)).toEqual([])
    },
    TIMEOUT,
  )

  it(
    'refuses changes to an Environment_Branch with protected_branch at every level that allows the tool',
    async () => {
      for (const level of ['non-production', 'full-with-approval'] as const) {
        const p = await newProject({ level })
        // switch_branch and create_branch: refused in authorize from the branch target.
        for (const [name, args] of [
          ['switch_branch', { branch: 'uat' }],
          ['switch_branch', { branch: 'main' }],
          ['create_branch', { name: 'uat' }],
        ] as const) {
          const error = errorOf(await call(name, { project: p.label, ...args }))
          expect(error.errorCode, `${name} at ${level}`).toBe('protected_branch')
        }
        expect((await g(p.root, ['branch', '--show-current'])).trim()).toBe('feature/work')

        // commit_files, pull_branch, push_branch: refused on the current Environment_Branch.
        await g(p.root, ['switch', 'main'])
        await write(p.root, 'force-app/a.cls', 'two\n')
        const commit = errorOf(await call('commit_files', { project: p.label, paths: ['force-app/a.cls'], message: 'm' }))
        expect(commit.errorCode).toBe('protected_branch')
        expect(commit.message).toContain('main')
        expect(errorOf(await call('push_branch', { project: p.label, remote: 'origin' })).errorCode).toBe('protected_branch')
        expect(errorOf(await call('pull_branch', { project: p.label })).errorCode).toBe('protected_branch')
        expect(await stagedPaths(p.root)).toEqual([])
      }
    },
    TIMEOUT,
  )

  it(
    'allows a feature branch created from an Environment_Branch',
    async () => {
      const p = await newProject()
      await g(p.root, ['switch', 'main'])
      const out = value<{ branch: string; from: string }>(await call('create_branch', { project: p.label, name: 'feature/next' }))
      expect(out).toMatchObject({ branch: 'feature/next', from: 'main' })
      expect((await g(p.root, ['branch', '--show-current'])).trim()).toBe('feature/next')
    },
    TIMEOUT,
  )

  it(
    'refuses switch_branch on a dirty tree with working_tree_dirty and the files, discarding nothing',
    async () => {
      const p = await newProject()
      await g(p.root, ['switch', '-c', 'feature/other'])
      await write(p.root, 'force-app/a.cls', 'other\n')
      await commitAll(p.root, 'other change')
      await g(p.root, ['switch', 'feature/work'])
      await write(p.root, 'force-app/a.cls', 'local edit\n')

      const error = errorOf(await call('switch_branch', { project: p.label, branch: 'feature/other' }))
      expect(error.errorCode).toBe('working_tree_dirty')
      expect(error.details?.files).toEqual(['force-app/a.cls'])
      expect((await g(p.root, ['branch', '--show-current'])).trim()).toBe('feature/work')

      await g(p.root, ['add', '--all'])
      await g(p.root, ['commit', '--message=save'])
      const out = value<{ branch: string; previous: string }>(await call('switch_branch', { project: p.label, branch: 'feature/other' }))
      expect(out).toEqual(expect.objectContaining({ branch: 'feature/other', previous: 'feature/work' }))
    },
    TIMEOUT,
  )

  it(
    'pushes the current branch, setting the upstream to the named Remote when none is set',
    async () => {
      const p = await newProject()
      const remote = await newBareRemote()
      await g(p.root, ['remote', 'add', 'origin', remote])

      const noUpstream = errorOf(await call('push_branch', { project: p.label }))
      expect(noUpstream.errorCode).toBe('git_failed')
      expect(noUpstream.details).toMatchObject({ kind: 'no_upstream' })

      const first = value<{ branch: string; upstream: string; setUpstream: boolean }>(await call('push_branch', { project: p.label, remote: 'origin' }))
      expect(first).toEqual({ project: p.label, branch: 'feature/work', upstream: 'origin/feature/work', setUpstream: true })
      expect((await g(remote, ['rev-parse', 'feature/work'])).trim()).toBe((await g(p.root, ['rev-parse', 'HEAD'])).trim())

      await write(p.root, 'force-app/a.cls', 'two\n')
      value(await call('commit_files', { project: p.label, paths: ['force-app/a.cls'], message: 'second' }))
      const second = value<{ setUpstream: boolean; upstream: string }>(await call('push_branch', { project: p.label }))
      expect(second).toMatchObject({ setUpstream: false, upstream: 'origin/feature/work' })
      expect((await g(remote, ['rev-parse', 'feature/work'])).trim()).toBe((await g(p.root, ['rev-parse', 'HEAD'])).trim())

      const fetched = value<{ remote: string }>(await call('fetch_remote', { project: p.label }))
      expect(fetched.remote).toBe('origin')
      const pulled = value<{ updated: boolean; branch: string }>(await call('pull_branch', { project: p.label }))
      expect(pulled).toMatchObject({ updated: false, branch: 'feature/work' })
    },
    TIMEOUT,
  )

  it(
    'answers project_busy naming the holder while another operation holds the Project_Lock',
    async () => {
      const p = await newProject()
      await write(p.root, 'force-app/a.cls', 'two\n')
      const handle = await lock.acquire(p.id, 'promotion P0001')
      expect(handle.ok).toBe(true)
      try {
        for (const [name, args] of [
          ['get_repository_status', {}],
          ['commit_files', { paths: ['force-app/a.cls'], message: 'm' }],
        ] as const) {
          const error = errorOf(await call(name, { project: p.label, ...args }))
          expect(error.errorCode).toBe('project_busy')
          expect(error.message).toContain('promotion P0001')
        }
        expect(await stagedPaths(p.root)).toEqual([])
      } finally {
        if (handle.ok) await handle.release()
      }
      // Released after each call: a second call goes through.
      value(await call('get_repository_status', { project: p.label }))
      value(await call('get_repository_status', { project: p.label }))
    },
    TIMEOUT,
  )

  it(
    'refuses mutating tools at read-only and hides an `off` project',
    async () => {
      const readOnly = await newProject({ level: 'read-only' })
      value(await call('get_repository_status', { project: readOnly.label }))
      expect(errorOf(await call('create_branch', { project: readOnly.label, name: 'feature/x' })).errorCode).toBe('permission_denied')
      const hidden = await newProject({ level: 'off' })
      expect(errorOf(await call('list_branches', { project: hidden.label })).errorCode).toBe('not_found')
    },
    TIMEOUT,
  )
})
