/**
 * Integration tests for story commits (lib/pipeline/stories.ts commitLocal and
 * commitFromOrg, R19.5–R19.10, R24.2) against real Git repositories in a temp
 * folder, with a temp bare repository as the Remote. Git's global and system
 * config are isolated (temp HOME, GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM) and
 * each repository gets a local identity. commitFromOrg runs the real
 * Project_Retrieve through the SampleOrgGateway.
 */

import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { setOrgDetailServiceForTests } from '@/lib/org-details/service'
import { createOrgRegistry } from '@/lib/environments/registry'
import type { WorkingTreeStatus } from '@/lib/git/repo'
import { runGit, setGitRootsResolver } from '@/lib/git/runner'
import { createInProcessProjectLock, type ProjectLock } from '@/lib/projects/lock'
import { createProjectRetrieveService, type ProjectRetrieveService } from '@/lib/projects/retrieve'
import type { LocalProject } from '@/lib/projects/types'
import { SampleOrgGateway } from '@/lib/salesforce/sample-gateway'
import { resetOrgGatewayForTests, setOrgGatewayForTests } from '@/lib/salesforce'
import { resetStorageForTests, setStorageForTests, type Environment, type OrgSourceMode } from '@/lib/storage'
import { MemoryStorage } from '@/lib/storage/memory'
import { createStoryService, storyCommitMessage, uncommittedFilesOf, type CommitStoryResult } from './stories'
import type { UserStory } from './types'

const ENV_KEYS = ['HOME', 'USERPROFILE', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'] as const
const savedEnv: Record<string, string | undefined> = {}
const CLASSES = 'force-app/main/default/classes'

let base: string
let counter = 0
let storage: MemoryStorage
let lock: ProjectLock
let retrieveService: ProjectRetrieveService

function service() {
  return createStoryService({ storage: () => storage, lock: () => lock, retrieve: () => retrieveService })
}

function makeRetrieveService(dataDir: string, mode: OrgSourceMode = 'sample'): ProjectRetrieveService {
  const gateway = new SampleOrgGateway()
  // The Change_Finder reads the process-wide storage and gateway.
  setStorageForTests(storage)
  setOrgGatewayForTests(gateway)
  const orgRegistry = createOrgRegistry({ storage: () => storage, gateway: async () => gateway, mode: () => mode })
  return createProjectRetrieveService({
    storage: () => storage,
    gateway: async () => gateway,
    orgRegistry: () => orgRegistry,
    mode: () => mode,
    dataDir: () => dataDir,
    jobs: new Map(),
  })
}

async function g(cwd: string, args: string[]): Promise<string> {
  const res = await runGit({ args, cwd, class: 'local' }, { allowedRoots: [base] })
  if (!res.ok) throw new Error(`git ${args.join(' ')} failed: ${res.error.message}`)
  return res.stdout.trim()
}

async function put(root: string, rel: string, text: string): Promise<void> {
  const abs = path.join(root, ...rel.split('/'))
  await mkdir(path.dirname(abs), { recursive: true })
  await writeFile(abs, text)
}

/**
 * A VC-enabled project: `main` has sfdx-project.json and ApexClass:Base, `int`
 * adds int.txt, and the checkout is on `int`. It has a pipeline and one story.
 */
async function newProject(mode: OrgSourceMode = 'cli'): Promise<{ project: LocalProject; story: UserStory }> {
  const root = path.join(base, `project-${++counter}`)
  await mkdir(root, { recursive: true })
  await put(root, 'sfdx-project.json', '{"packageDirectories":[{"path":"force-app","default":true}]}')
  await put(root, `${CLASSES}/Base.cls`, 'public class Base {}\n')
  await put(root, `${CLASSES}/Base.cls-meta.xml`, '<ApexClass/>\n')
  await g(root, ['init', '-b', 'main'])
  await g(root, ['config', '--local', 'user.name', 'Test User'])
  await g(root, ['config', '--local', 'user.email', 'test@example.com'])
  await g(root, ['add', '--all'])
  await g(root, ['commit', '--message=initial'])
  await g(root, ['switch', '-c', 'int'])
  await put(root, 'int.txt', 'int only\n')
  await g(root, ['add', '--all'])
  await g(root, ['commit', '--message=int work'])

  const created = await storage.projects.create({ mode, label: `Project ${counter}`, root, defaultPackageDir: 'force-app' })
  await storage.projects.setVersionControl(created.id, true)
  const project = { ...created, versionControl: true }
  await storage.pipelines.save({
    projectId: project.id,
    mainBranch: 'main',
    stages: [
      { environmentId: 'env-int', envBranch: 'int' },
      { environmentId: 'env-prod', envBranch: 'main' },
    ],
  })
  const res = await service().create({ projectId: project.id, title: 'Story' })
  if (!res.ok) throw new Error(messageOf(res))
  return { project, story: res.story }
}

async function addBareRemote(project: LocalProject): Promise<string> {
  const remote = path.join(base, `remote-${++counter}.git`)
  await mkdir(remote)
  await g(remote, ['init', '--bare', '-b', 'main'])
  await g(project.root, ['remote', 'add', 'origin', remote])
  return remote
}

function ok(res: CommitStoryResult): Extract<CommitStoryResult, { ok: true }> {
  if (!res.ok) throw new Error(`expected ok, got ${res.reason}: ${messageOf(res)}`)
  return res
}

/** A result's message; `project_busy` carries none. */
function messageOf(res: object): string {
  return 'message' in res && typeof res.message === 'string' ? res.message : ''
}

const filesOf = (root: string, ref: string) => g(root, ['log', '-1', '--name-only', '--format=', ref]).then((s) => s.split('\n').filter(Boolean).sort())

beforeAll(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'opendeploy-story-commit-')))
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
  resetStorageForTests()
  resetOrgGatewayForTests()
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}, 60_000)

beforeEach(async () => {
  storage = new MemoryStorage()
  lock = createInProcessProjectLock()
  setOrgDetailServiceForTests()
  const dataDir = path.join(base, `data-${++counter}`)
  await mkdir(dataDir)
  retrieveService = makeRetrieveService(dataDir)
})

describe('storyCommitMessage (R19.5)', () => {
  it('prefixes the story id unless the message already begins with it', () => {
    expect(storyCommitMessage('US-0001', '  Add login ')).toBe('US-0001: Add login')
    expect(storyCommitMessage('US-0001', 'US-0001: Add login')).toBe('US-0001: Add login')
    expect(storyCommitMessage('US-0001', 'US-0001 Add login')).toBe('US-0001 Add login')
    expect(storyCommitMessage('US-0001', 'US-00012 other')).toBe('US-0001: US-00012 other')
  })
})

describe('uncommittedFilesOf (R19.7)', () => {
  it('lists uncommitted files that belong to the given components', () => {
    const f = (p: string) => ({ path: p, index: ' ', worktree: 'M', kind: 'tracked' })
    const status = {
      currentBranch: 'int',
      upstream: null,
      ahead: 0,
      behind: 0,
      hasCommits: true,
      staged: [],
      changed: [f(`${CLASSES}/A.cls`), f(`${CLASSES}/B.cls`)],
      untracked: [{ path: `${CLASSES}/A.cls-meta.xml`, index: '?', worktree: '?', kind: 'untracked' }],
    } as unknown as WorkingTreeStatus
    expect(uncommittedFilesOf(status, ['ApexClass:A'])).toEqual([`${CLASSES}/A.cls`, `${CLASSES}/A.cls-meta.xml`])
  })
})

describe('commitLocal (R19.5, R19.8)', () => {
  it('switches to the Feature_Branch and commits exactly the selected components with the story id', async () => {
    const { project, story } = await newProject()
    const root = project.root
    await put(root, `${CLASSES}/Alpha.cls`, 'public class Alpha {}\n')
    await put(root, `${CLASSES}/Alpha.cls-meta.xml`, '<ApexClass/>\n')
    await put(root, `${CLASSES}/Base.cls`, 'public class Base { /* edited */ }\n')
    await put(root, 'notes.txt', 'staged but not selected\n')
    await g(root, ['add', '--', 'notes.txt'])

    const res = ok(await service().commitLocal({ projectId: project.id, storyId: story.id, componentIds: ['ApexClass:Alpha'], message: 'Add Alpha' }))

    expect(res).toMatchObject({ branch: 'feature/US-0001', committed: ['ApexClass:Alpha'], push: { status: 'no_remote' } })
    expect(res.story.changeList).toEqual(['ApexClass:Alpha'])
    expect(await g(root, ['branch', '--show-current'])).toBe('feature/US-0001')
    expect(await g(root, ['rev-parse', 'feature/US-0001'])).toBe(res.sha)
    expect(await g(root, ['log', '-1', '--format=%s'])).toBe('US-0001: Add Alpha')
    expect(await filesOf(root, 'HEAD')).toEqual([`${CLASSES}/Alpha.cls`, `${CLASSES}/Alpha.cls-meta.xml`])
    // The Feature_Branch was cut from main, so int's work is not in it.
    expect(await g(root, ['rev-parse', 'HEAD~1'])).toBe(await g(root, ['rev-parse', 'main']))
    // Other changes are untouched: the unselected edit stays unstaged, notes.txt stays staged.
    expect(await g(root, ['diff', '--name-only'])).toBe(`${CLASSES}/Base.cls`)
    expect(await g(root, ['diff', '--name-only', '--staged'])).toBe('notes.txt')

    // A second commit unions into the change list (R19.8).
    const again = ok(
      await service().commitLocal({ projectId: project.id, storyId: story.id, componentIds: ['ApexClass:Base'], message: 'US-0001 edit Base' }),
    )
    expect(again.story.changeList).toEqual(['ApexClass:Alpha', 'ApexClass:Base'])
    expect(await g(root, ['log', '-1', '--format=%s'])).toBe('US-0001 edit Base')
    expect((await storage.userStories.get(project.id, story.id))?.changeList).toEqual(['ApexClass:Alpha', 'ApexClass:Base'])
  })

  it('pushes the Feature_Branch to the Remote and sets its upstream (R19.10)', async () => {
    const { project, story } = await newProject()
    const remote = await addBareRemote(project)
    await put(project.root, `${CLASSES}/Alpha.cls`, 'public class Alpha {}\n')

    const first = ok(await service().commitLocal({ projectId: project.id, storyId: story.id, componentIds: ['ApexClass:Alpha'], message: 'one' }))
    expect(first.push).toEqual({ status: 'pushed', remote: 'origin' })
    expect(await g(remote, ['rev-parse', 'feature/US-0001'])).toBe(first.sha)
    expect(await g(project.root, ['rev-parse', '--abbrev-ref', 'feature/US-0001@{upstream}'])).toBe('origin/feature/US-0001')

    await put(project.root, `${CLASSES}/Alpha.cls`, 'public class Alpha { }\n')
    const second = ok(await service().commitLocal({ projectId: project.id, storyId: story.id, componentIds: ['ApexClass:Alpha'], message: 'two' }))
    expect(second.push).toEqual({ status: 'pushed', remote: 'origin' })
    expect(await g(remote, ['rev-parse', 'feature/US-0001'])).toBe(second.sha)
  })
})

describe('commitLocal refusals', () => {
  it('rejects an empty message and an empty or unchanged selection', async () => {
    const { project, story } = await newProject()
    await put(project.root, `${CLASSES}/Alpha.cls`, 'public class Alpha {}\n')
    const commit = (componentIds: string[], message = 'msg') =>
      service().commitLocal({ projectId: project.id, storyId: story.id, componentIds, message })

    expect(await commit(['ApexClass:Alpha'], '   ')).toMatchObject({ ok: false, reason: 'empty_message' })
    expect(await commit([])).toMatchObject({ ok: false, reason: 'nothing_selected' })
    // Base has no change: refused after the switch, which is then undone.
    expect(await commit(['ApexClass:Base'])).toMatchObject({ ok: false, reason: 'nothing_selected' })
    expect(await g(project.root, ['branch', '--show-current'])).toBe('int')
    expect(await g(project.root, ['rev-parse', 'feature/US-0001'])).toBe(await g(project.root, ['rev-parse', 'main']))
    expect((await storage.userStories.get(project.id, story.id))?.changeList).toEqual([])
  })

  it('rejects a deleted component and says deletions are out of scope (R19.9)', async () => {
    const { project, story } = await newProject()
    await rm(path.join(project.root, ...CLASSES.split('/'), 'Base.cls'))
    await rm(path.join(project.root, ...CLASSES.split('/'), 'Base.cls-meta.xml'))
    const res = await service().commitLocal({ projectId: project.id, storyId: story.id, componentIds: ['ApexClass:Base'], message: 'm' })
    expect(res).toMatchObject({ ok: false, reason: 'deleted_selected', ids: ['ApexClass:Base'] })
    expect(messageOf(res)).toContain('out of scope')
    expect(await g(project.root, ['branch', '--show-current'])).toBe('int')
  })

  it('asks for a Git identity before committing (R24.2)', async () => {
    const { project, story } = await newProject()
    await g(project.root, ['config', '--local', '--unset', 'user.email'])
    await put(project.root, `${CLASSES}/Alpha.cls`, 'public class Alpha {}\n')
    const res = await service().commitLocal({ projectId: project.id, storyId: story.id, componentIds: ['ApexClass:Alpha'], message: 'm' })
    expect(res).toMatchObject({ ok: false, reason: 'identity_required', missing: ['email'] })
    expect(await g(project.root, ['branch', '--show-current'])).toBe('int')
    expect(await g(project.root, ['rev-parse', 'feature/US-0001'])).toBe(await g(project.root, ['rev-parse', 'main']))
  })

  it('reports dirty_conflict with the files when the switch would overwrite uncommitted work', async () => {
    const { project, story } = await newProject()
    await put(project.root, 'int.txt', 'edited, and absent on the feature branch\n')
    await put(project.root, `${CLASSES}/Alpha.cls`, 'public class Alpha {}\n')
    const res = await service().commitLocal({ projectId: project.id, storyId: story.id, componentIds: ['ApexClass:Alpha'], message: 'm' })
    expect(res).toMatchObject({ ok: false, reason: 'dirty_conflict', files: ['int.txt'] })
    expect(await g(project.root, ['branch', '--show-current'])).toBe('int')
  })

  it('rejects an unknown story and reports project_busy while the lock is held', async () => {
    const { project, story } = await newProject()
    await put(project.root, `${CLASSES}/Alpha.cls`, 'public class Alpha {}\n')
    const input = { projectId: project.id, storyId: story.id, componentIds: ['ApexClass:Alpha'], message: 'm' }
    expect(await service().commitLocal({ ...input, storyId: 'US-0099' })).toMatchObject({ reason: 'story_unknown' })
    const held = await lock.acquire(project.id, 'git.commit')
    expect(await service().commitLocal(input)).toMatchObject({ ok: false, reason: 'project_busy' })
    if (held.ok) await held.release()
  })
})

describe('commitFromOrg (R19.6, R19.7)', () => {
  async function sampleSetup() {
    const { project, story } = await newProject('sample')
    const dev: Environment = await storage.environments.create({
      username: 'sample-dev@opendeploy.sample',
      alias: 'sample-dev',
      label: 'Dev',
      orgType: 'sandbox',
      instanceUrl: null,
      mode: 'sample',
    })
    const listed = await retrieveService.listChanges({ projectId: project.id, sourceEnvId: dev.id })
    if (!listed.ok) throw new Error(listed.message)
    const apex = listed.listing.changes.find((c) => c.kind !== 'deleted' && c.id.startsWith('ApexClass:'))
    if (!apex) throw new Error('the sample org has no ApexClass change')
    return { project, story, dev, changeId: apex.id, className: apex.id.slice('ApexClass:'.length) }
  }

  it('retrieves the selected Changes into the Feature_Branch and commits them', async () => {
    const { project, story, dev, changeId, className } = await sampleSetup()
    const res = ok(
      await service().commitFromOrg({ projectId: project.id, storyId: story.id, sourceEnvId: dev.id, changeIds: [changeId], message: 'From Dev' }),
    )
    expect(res.committed).toEqual([changeId])
    expect(res.story.changeList).toEqual([changeId])
    expect(await g(project.root, ['branch', '--show-current'])).toBe('feature/US-0001')
    expect(await g(project.root, ['log', '-1', '--format=%s'])).toBe('US-0001: From Dev')
    const committed = await filesOf(project.root, 'HEAD')
    expect(committed).toContain(`${CLASSES}/${className}.cls`)
    for (const file of committed) expect(file.startsWith(`${CLASSES}/${className}.cls`)).toBe(true)
    expect(await g(project.root, ['status', '--porcelain'])).toBe('')
  })

  it('refuses with the file list when the retrieve would overwrite uncommitted files, and retrieves nothing', async () => {
    const { project, story, dev, changeId, className } = await sampleSetup()
    const local = `${CLASSES}/${className}.cls`
    await put(project.root, local, 'local edit not yet committed\n')
    const res = await service().commitFromOrg({ projectId: project.id, storyId: story.id, sourceEnvId: dev.id, changeIds: [changeId], message: 'm' })
    expect(res).toMatchObject({ ok: false, reason: 'dirty_conflict', files: [local] })
    expect(messageOf(res)).toContain(local)
    expect(await storage.retrieveSnapshots.get(project.id)).toBeNull()
    expect(await g(project.root, ['branch', '--show-current'])).toBe('int')
    expect(existsSync(path.join(project.root, ...`${CLASSES}/${className}.cls-meta.xml`.split('/')))).toBe(false)
  })
})
