/**
 * Local_Changes with Version_Control on (R4.2, R4.4), against real temporary Git
 * repositories. Git's global and system config are isolated (temp HOME,
 * GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM) and the IDE askpass variables are
 * cleared, as in lib/git/repo.test.ts; the commit identity is set locally.
 */
import { mkdir, mkdtemp, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { runGit, setGitRootsResolver } from '@/lib/git/runner'
import type { WorkingTreeStatus } from '@/lib/git/status'
import { MemoryStorage } from '@/lib/storage/memory'
import { createLocalChangesService, foldWorkingTree } from './local-changes'
import type { LocalProject } from './types'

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
let base: string
let counter = 0

let root: string
let storage: MemoryStorage
let project: LocalProject

const CLS = 'force-app/main/default/classes'

async function g(args: string[]): Promise<string> {
  const res = await runGit({ args, cwd: root, class: 'local' }, { allowedRoots: [base] })
  if (!res.ok) throw new Error(`git ${args.join(' ')} failed: ${res.error.message}`)
  return res.stdout
}

async function put(rel: string, content: string): Promise<void> {
  const abs = path.join(root, rel)
  await mkdir(path.dirname(abs), { recursive: true })
  await writeFile(abs, content)
}

function service() {
  return createLocalChangesService({ storage: () => storage, mode: () => 'sample' })
}

async function changes() {
  const result = await service().getLocalChanges(project.id)
  if (result.status !== 'ok') throw new Error(`expected ok, got ${result.status}`)
  return result
}

beforeAll(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'od-local-changes-git-')))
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
  setGitRootsResolver(null)
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  await rm(base, { recursive: true, force: true })
})

beforeEach(async () => {
  root = path.join(base, `project-${++counter}`)
  await mkdir(root)
  await put('sfdx-project.json', JSON.stringify({ packageDirectories: [{ path: 'force-app', default: true }] }))
  await put(`${CLS}/A.cls`, 'class A {}')
  await put(`${CLS}/A.cls-meta.xml`, '<meta/>')
  await put(`${CLS}/Old.cls`, 'class Old {}')
  await put(`${CLS}/Old.cls-meta.xml`, '<meta/>')
  await put('README.md', 'readme')
  await g(['init', '-b', 'main'])
  await g(['config', '--local', 'user.name', 'Test User'])
  await g(['config', '--local', 'user.email', 'test@example.com'])
  await g(['add', '--', '.'])
  await g(['commit', '--message=initial'])
  storage = new MemoryStorage()
  project = await storage.projects.create({ mode: 'sample', label: 'App', root, defaultPackageDir: 'force-app' })
  await storage.projects.setVersionControl(project.id, true)
})

describe('getLocalChanges with Version_Control on', () => {
  it('reports a clean tree as no changes, with the working_tree baseline and no Retrieve_Snapshot needed', async () => {
    const result = await changes()
    expect(result.baseline).toEqual({ kind: 'working_tree', currentBranch: 'main', hasCommits: true })
    expect(result.changes).toEqual([])
  })

  it('folds changed, staged, and untracked files into components and classifies them (R4.2, R4.4)', async () => {
    await put(`${CLS}/A.cls`, 'class A { void x() {} }') // changed, unstaged
    await put(`${CLS}/B.cls`, 'class B {}') // staged new file
    await put(`${CLS}/B.cls-meta.xml`, '<meta/>')
    await g(['add', '--', `${CLS}/B.cls`, `${CLS}/B.cls-meta.xml`])
    await put(`${CLS}/C.cls`, 'class C {}') // untracked
    await unlink(path.join(root, `${CLS}/Old.cls`)) // deleted, both files
    await unlink(path.join(root, `${CLS}/Old.cls-meta.xml`))
    await put('README.md', 'changed outside every package directory')
    await put('notes.txt', 'untracked outside every package directory')

    const result = await changes()
    expect(result.changes).toEqual([
      {
        id: 'ApexClass:A',
        type: 'ApexClass',
        fullName: 'A',
        class: 'modified',
        files: [{ path: `${CLS}/A.cls`, class: 'modified' }],
      },
      {
        id: 'ApexClass:B',
        type: 'ApexClass',
        fullName: 'B',
        class: 'added',
        files: [
          { path: `${CLS}/B.cls`, class: 'added' },
          { path: `${CLS}/B.cls-meta.xml`, class: 'added' },
        ],
      },
      {
        id: 'ApexClass:C',
        type: 'ApexClass',
        fullName: 'C',
        class: 'added',
        files: [{ path: `${CLS}/C.cls`, class: 'added' }],
      },
      {
        id: 'ApexClass:Old',
        type: 'ApexClass',
        fullName: 'Old',
        class: 'deleted',
        files: [
          { path: `${CLS}/Old.cls`, class: 'deleted' },
          { path: `${CLS}/Old.cls-meta.xml`, class: 'deleted' },
        ],
      },
    ])
  })

  it('treats a component with one file deleted and others kept as modified', async () => {
    await unlink(path.join(root, `${CLS}/Old.cls-meta.xml`))
    await g(['add', '--', `${CLS}/Old.cls-meta.xml`])
    const result = await changes()
    expect(result.changes.map((c) => [c.id, c.class, c.files])).toEqual([
      ['ApexClass:Old', 'modified', [{ path: `${CLS}/Old.cls-meta.xml`, class: 'deleted' }]],
    ])
  })

  it('reports a staged rename as the old component deleted and the new one added', async () => {
    for (const ext of ['cls', 'cls-meta.xml']) {
      await rename(path.join(root, `${CLS}/Old.${ext}`), path.join(root, `${CLS}/New.${ext}`))
      await g(['add', '--', `${CLS}/Old.${ext}`, `${CLS}/New.${ext}`])
    }
    const result = await changes()
    expect(result.changes.map((c) => [c.id, c.class])).toEqual([
      ['ApexClass:New', 'added'],
      ['ApexClass:Old', 'deleted'],
    ])
  })

  it('recomputes on every call (R4.5)', async () => {
    const svc = service()
    expect((await svc.getLocalChanges(project.id)).status === 'ok').toBe(true)
    await put(`${CLS}/A.cls`, 'class A { int y; }')
    const second = await svc.getLocalChanges(project.id)
    expect(second.status === 'ok' && second.changes.map((c) => c.id)).toEqual(['ApexClass:A'])
  })

  it('lists every file as added on an unborn branch', async () => {
    await rm(path.join(root, '.git'), { recursive: true, force: true })
    await g(['init', '-b', 'main'])
    const result = await changes()
    expect(result.baseline).toEqual({ kind: 'working_tree', currentBranch: 'main', hasCommits: false })
    expect(result.changes.map((c) => [c.id, c.class])).toEqual([
      ['ApexClass:A', 'added'],
      ['ApexClass:Old', 'added'],
    ])
  })

  it('maps a Git failure to a typed git_error result', async () => {
    await rm(path.join(root, '.git'), { recursive: true, force: true })
    const result = await service().getLocalChanges(project.id)
    expect(result).toMatchObject({ status: 'git_error', kind: 'not_a_repo' })
  })

  it('keeps using the Retrieve_Snapshot when Version_Control is off', async () => {
    await storage.projects.setVersionControl(project.id, false)
    expect((await service().getLocalChanges(project.id)).status).toBe('no_baseline')
  })
})

describe('foldWorkingTree', () => {
  const dirs = [{ path: 'force-app', default: true }]
  const status = (over: Partial<WorkingTreeStatus>): WorkingTreeStatus => ({
    currentBranch: 'main',
    upstream: null,
    ahead: 0,
    behind: 0,
    hasCommits: true,
    staged: [],
    changed: [],
    untracked: [],
    ...over,
  })

  it('classifies a file added only to the meta of an existing component as a modified component', () => {
    const changes = foldWorkingTree(
      status({ untracked: [{ path: `${CLS}/A.cls-meta.xml`, index: '?', worktree: '?', kind: 'untracked' }] }),
      dirs,
      [`${CLS}/A.cls`, `${CLS}/A.cls-meta.xml`],
    )
    expect(changes.map((c) => [c.id, c.class])).toEqual([['ApexClass:A', 'modified']])
  })

  it('classifies an entry in both staged and changed once, and drops an added-then-removed file', () => {
    const am = { path: `${CLS}/A.cls`, index: 'M', worktree: 'M', kind: 'tracked' } as const
    const ad = { path: `${CLS}/Z.cls`, index: 'A', worktree: 'D', kind: 'tracked' } as const
    const changes = foldWorkingTree(status({ staged: [am, ad], changed: [am, ad] }), dirs, [`${CLS}/A.cls`])
    expect(changes).toEqual([
      {
        id: 'ApexClass:A',
        type: 'ApexClass',
        fullName: 'A',
        class: 'modified',
        files: [{ path: `${CLS}/A.cls`, class: 'modified' }],
      },
    ])
  })
})
