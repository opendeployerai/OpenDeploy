import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createOrgRegistry } from '@/lib/environments/registry'
import { runGit, setGitRootsResolver } from '@/lib/git/runner'
import { createStoryService } from '@/lib/pipeline/stories'
import { createInProcessProjectLock } from '@/lib/projects/lock'
import { createProjectRegistry } from '@/lib/projects/registry'
import type { OrgChange } from '@/lib/salesforce/gateway'
import { createMemoryCancellationStore, SampleOrgGateway } from '@/lib/salesforce/sample-gateway'
import { MemoryStorage } from '@/lib/storage/memory'
import type { OrgType } from '@/lib/storage/types'
import type { AgentAccessLevel } from '../access/levels'
import { type DispatchDeps, type DispatchExtra, dispatch, type ToolCallResult } from '../pipeline'
import { createSessionLimiter } from '../rate-limit'
import type { ChangeFinder, McpServices } from '../services'
import type { ElicitationPort } from '../tool'
import { TOOL_CATALOG } from './index'
import { commitToUserStory, createUserStory, getUserStory, listUserStories } from './stories'

function hasGit(): boolean {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

const GIT = hasGit()
const START = Date.parse('2026-03-01T12:00:00Z')
const CLASSES = 'force-app/main/default/classes'
const ENV_KEYS = ['HOME', 'USERPROFILE', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'] as const
const savedEnv: Record<string, string | undefined> = {}
const noElicit: ElicitationPort = { supported: false, request: () => Promise.reject(new Error('no elicitation')) }

type StoryOut = {
  storyId: string
  title: string
  featureBranch: string
  startStage: { environment: string | null; branch: string } | null
  currentStage: { environment: string | null; branch: string } | null
  changeCount: number
  startedBy: { kind: string; client?: string; version?: string }
}

let base: string
let counter = 0
let storage: MemoryStorage
let deps: DispatchDeps
let extra: DispatchExtra
let available: boolean
let listings: Map<string, OrgChange[]>
let projectId: string
let root: string
let devId: string

function value<T>(result: ToolCallResult): T {
  expect(result.isError, JSON.stringify(result.structuredContent)).toBeUndefined()
  return result.structuredContent as T
}

function errorOf(result: ToolCallResult) {
  expect(result.isError).toBe(true)
  return result.structuredContent as { errorCode: string; message: string; nextAction: string; details?: Record<string, unknown> }
}

async function g(cwd: string, args: string[]): Promise<string> {
  const res = await runGit({ args, cwd, class: 'local' }, { allowedRoots: [base] })
  if (!res.ok) throw new Error(`git ${args.join(' ')} failed: ${res.error.message}`)
  return res.stdout.trim()
}

async function put(dir: string, rel: string, text: string): Promise<void> {
  const abs = path.join(dir, ...rel.split('/'))
  await mkdir(path.dirname(abs), { recursive: true })
  await writeFile(abs, text)
}

async function addEnv(label: string, username: string, orgType: OrgType, level: AgentAccessLevel): Promise<string> {
  const env = await storage.environments.create({ username, alias: null, label, orgType, instanceUrl: null, mode: 'sample' })
  await storage.accessLevels.set('environment', env.id, level)
  return env.id
}

async function addProject(label: string, dir: string, level: AgentAccessLevel): Promise<string> {
  const project = await storage.projects.create({ mode: 'sample', label, root: dir, defaultPackageDir: 'force-app' })
  await storage.projects.setVersionControl(project.id, true)
  await storage.accessLevels.set('project', project.id, level)
  return project.id
}

/** A DX project with one commit on `main` (ApexClass:Base) and a local identity. */
async function initRepo(dir: string): Promise<void> {
  await put(dir, 'sfdx-project.json', '{"packageDirectories":[{"path":"force-app","default":true}]}')
  await put(dir, `${CLASSES}/Base.cls`, 'public class Base {}\n')
  await put(dir, `${CLASSES}/Base.cls-meta.xml`, '<ApexClass/>\n')
  await g(dir, ['init', '-b', 'main'])
  await g(dir, ['config', '--local', 'user.name', 'Test User'])
  await g(dir, ['config', '--local', 'user.email', 'test@example.com'])
  await g(dir, ['add', '--all'])
  await g(dir, ['commit', '--message=initial'])
}

beforeAll(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'opendeploy-mcp-stories-')))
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
  await storage.agentSettings.set({ enabled: true })
  available = true
  listings = new Map()
  root = path.join(base, `project-${++counter}`)
  await mkdir(root, { recursive: true })

  devId = await addEnv('Dev', 'sample-dev@opendeploy.sample', 'sandbox', 'full-with-approval')
  const prodId = await addEnv('Prod', 'sample-prod@opendeploy.sample', 'production', 'full-with-approval')
  projectId = await addProject('App', root, 'full-with-approval')
  await storage.pipelines.save({
    projectId,
    mainBranch: 'main',
    stages: [
      { environmentId: devId, envBranch: 'int' },
      { environmentId: prodId, envBranch: 'main' },
    ],
  })
  const hiddenId = await addProject('Hidden', path.join(base, `hidden-${counter}`), 'off')
  await storage.userStories.create({ projectId: hiddenId, title: 'Secret', startStageId: 'none' })

  const finder: ChangeFinder = {
    listChanges: async (envId) => ({ tracking: true, changes: [...(listings.get(envId) ?? [])], fetchedAt: new Date(START).toISOString(), windowDays: 7 }),
    resolveSelection: async () => {
      throw new Error('not used')
    },
  }
  const lock = createInProcessProjectLock()
  const services = {
    storage,
    registry: createOrgRegistry({
      storage: () => storage,
      gateway: async () => new SampleOrgGateway({ now: () => START, cancellations: createMemoryCancellationStore() }),
      mode: () => 'sample',
      now: () => START,
    }),
    finder,
    projects: createProjectRegistry({ storage: () => storage, mode: () => 'sample' }),
    stories: createStoryService({ storage: () => storage, lock: () => lock }),
  } as unknown as McpServices

  extra = {
    session: {
      id: 'session-1',
      transport: 'stdio',
      client: { name: 'test-client', version: '1.0.0' },
      capabilities: undefined,
      limiter: createSessionLimiter({ now: () => START }),
      elicit: noElicit,
    },
  }
  deps = {
    storage: () => storage,
    mode: () => 'sample',
    now: () => START,
    services: () => ({ ...services, stories: available ? services.stories : null }),
    serviceAvailable: (area) => available || area !== 'pipeline',
    settingsAddress: () => 'http://127.0.0.1:3000/settings/agent',
    outputCheck: 'throw',
    stderr: () => {},
  }
})

async function firstStageId(): Promise<string> {
  const pipeline = await storage.pipelines.get(projectId)
  return [...pipeline!.stages].sort((a, b) => a.position - b.position)[0].id
}

describe('catalog', () => {
  it('registers the story tools with needs pipeline and the catalog annotations', () => {
    const byName = new Map(TOOL_CATALOG.map((tool) => [tool.name, tool]))
    expect(byName.get('list_user_stories')?.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false })
    expect(byName.get('get_user_story')?.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false })
    expect(byName.get('create_user_story')?.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false })
    expect(byName.get('commit_to_user_story')?.annotations).toEqual({ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true })
    for (const tool of [listUserStories, getUserStory, createUserStory, commitToUserStory]) {
      expect(tool.needs).toEqual(['pipeline'])
      expect(tool.description).toMatch(/Cannot start an Approval_Request/)
    }
  })
})

describe('list_user_stories and get_user_story', () => {
  beforeEach(async () => {
    const start = await firstStageId()
    await storage.userStories.create({ projectId, title: 'Login page', startStageId: start })
    const second = await storage.userStories.create({ projectId, title: 'Invoice API', startStageId: start })
    await storage.userStories.addChanges(projectId, second.id, ['ApexClass:Invoice'])
    await storage.agentOrigins.record('story', projectId, second.id, { name: 'claude-code', version: '2.0.0' }, 'other-session')
  })

  it('lists stories in id order with stage and who created them, and pages with nextCursor', async () => {
    const out = value<{ items: StoryOut[]; total: number; nextCursor: string | null }>(
      await dispatch(listUserStories, { project: 'App' }, extra, deps),
    )
    expect(out.total).toBe(2)
    expect(out.items.map((s) => s.storyId)).toEqual(['US-0001', 'US-0002'])
    expect(out.items[0]).toMatchObject({
      title: 'Login page',
      featureBranch: 'feature/US-0001',
      startStage: { environment: 'Dev', branch: 'int' },
      currentStage: { environment: 'Dev', branch: 'int' },
      changeCount: 0,
      startedBy: { kind: 'user' },
    })
    expect(out.items[1]).toMatchObject({ changeCount: 1, startedBy: { kind: 'agent', client: 'claude-code', version: '2.0.0' } })

    const first = value<{ items: StoryOut[]; nextCursor: string | null }>(await dispatch(listUserStories, { project: 'App', limit: 1 }, extra, deps))
    expect(first.items.map((s) => s.storyId)).toEqual(['US-0001'])
    const next = value<{ items: StoryOut[]; nextCursor: string | null }>(
      await dispatch(listUserStories, { project: 'App', limit: 1, cursor: first.nextCursor }, extra, deps),
    )
    expect(next.items.map((s) => s.storyId)).toEqual(['US-0002'])
    expect(next.nextCursor).toBeNull()
  })

  it('returns one story with its Story_Stage_Status in every stage in order', async () => {
    const pipeline = await storage.pipelines.get(projectId)
    const prodStage = pipeline!.stages.find((s) => s.envBranch === 'main')!
    await storage.storyStageStatuses.set(projectId, {
      storyId: 'US-0002',
      stageId: prodStage.id,
      value: 'deployed',
      promotionId: 'P-0001',
      updatedAt: new Date(START).toISOString(),
      priorValue: null,
      priorPromotionId: null,
    })
    const out = value<StoryOut & { changeList: string[]; stages: Array<Record<string, unknown>> }>(
      await dispatch(getUserStory, { project: 'App', storyId: 'US-0002' }, extra, deps),
    )
    expect(out).toMatchObject({ storyId: 'US-0002', changeList: ['ApexClass:Invoice'], currentStage: { environment: 'Prod', branch: 'main' } })
    expect(out.stages).toEqual([
      expect.objectContaining({ environment: 'Dev', branch: 'int', position: 0, status: 'not_present', present: true }),
      expect.objectContaining({ environment: 'Prod', branch: 'main', position: 1, status: 'deployed', present: true, promotionId: 'P-0001' }),
    ])
  })

  it('answers an unknown story with not_found', async () => {
    expect(errorOf(await dispatch(getUserStory, { project: 'App', storyId: 'US-0099' }, extra, deps)).errorCode).toBe('not_found')
  })

  it('hides a project at `off` exactly like an unknown project', async () => {
    const listed = errorOf(await dispatch(listUserStories, { project: 'Hidden' }, extra, deps))
    expect(listed.errorCode).toBe('not_found')
    expect(listed.details?.validLabels).toEqual(['App'])
    expect(errorOf(await dispatch(getUserStory, { project: 'Hidden', storyId: 'US-0001' }, extra, deps)).errorCode).toBe('not_found')
    expect(errorOf(await dispatch(createUserStory, { project: 'Hidden', title: 'x' }, extra, deps)).errorCode).toBe('not_found')
  })

  it('answers not_available while the pipeline area is missing', async () => {
    available = false
    for (const [tool, input] of [
      [listUserStories, { project: 'App' }],
      [getUserStory, { project: 'App', storyId: 'US-0001' }],
      [createUserStory, { project: 'App', title: 'New' }],
      [commitToUserStory, { project: 'App', storyId: 'US-0001', changes: ['ApexClass:A'], message: 'm' }],
    ] as const) {
      const error = errorOf(await dispatch(tool, input, extra, deps))
      expect(error.errorCode).toBe('not_available')
    }
  })
})

describe('commit_to_user_story with Environment Changes', () => {
  it('refuses deleted Changes before any Git or org work', async () => {
    await storage.userStories.create({ projectId, title: 'Story', startStageId: await firstStageId() })
    listings.set(devId, [
      { id: 'ApexClass:Keep', type: 'ApexClass', name: 'Keep', modifiedBy: 'Ada', lastModified: '2026-02-28T10:00:00.000Z', kind: 'changed', namespace: null, displayName: 'Keep', installed: false },
      { id: 'ApexTrigger:Gone', type: 'ApexTrigger', name: 'Gone', modifiedBy: 'Ada', lastModified: '2026-02-28T10:00:00.000Z', kind: 'deleted', namespace: null, displayName: 'Gone', installed: false },
    ])
    const error = errorOf(
      await dispatch(
        commitToUserStory,
        { project: 'App', storyId: 'US-0001', environment: 'Dev', changes: ['ApexClass:Keep', 'ApexTrigger:Gone'], message: 'Add' },
        extra,
        deps,
      ),
    )
    expect(error.errorCode).toBe('invalid_input')
    expect(error.details).toMatchObject({ ids: ['ApexTrigger:Gone'] })
    expect((await storage.userStories.get(projectId, 'US-0001'))!.changeList).toEqual([])
  })
})

describe.runIf(GIT)('create_user_story and commit_to_user_story against a Git repository', () => {
  beforeEach(async () => {
    await initRepo(root)
  })

  it('creates the story and its Feature_Branch and records the client as its creator', async () => {
    const out = value<StoryOut & { project: string }>(await dispatch(createUserStory, { project: 'App', title: '  Login page ' }, extra, deps))
    expect(out).toMatchObject({
      project: 'App',
      storyId: 'US-0001',
      title: 'Login page',
      featureBranch: 'feature/US-0001',
      startStage: { environment: 'Dev', branch: 'int' },
      startedBy: { kind: 'agent', client: 'test-client', version: '1.0.0' },
    })
    expect(await g(root, ['rev-parse', 'feature/US-0001'])).toBe(await g(root, ['rev-parse', 'main']))
    const origins = await storage.agentOrigins.get('story', projectId, ['US-0001'])
    expect(origins.get('US-0001')).toEqual({ name: 'test-client', version: '1.0.0' })

    const listed = value<{ items: StoryOut[] }>(await dispatch(listUserStories, { project: 'App' }, extra, deps))
    expect(listed.items[0].startedBy).toEqual({ kind: 'agent', client: 'test-client', version: '1.0.0' })
  })

  it('maps a title the story service refuses to invalid_input', async () => {
    const error = errorOf(await dispatch(createUserStory, { project: 'App', title: '   ' }, extra, deps))
    expect(error.errorCode).toBe('invalid_input')
    expect(await storage.userStories.list(projectId)).toEqual([])
  })

  it('commits selected Local_Changes to the Feature_Branch', async () => {
    value(await dispatch(createUserStory, { project: 'App', title: 'Alpha' }, extra, deps))
    await put(root, `${CLASSES}/Alpha.cls`, 'public class Alpha {}\n')
    await put(root, `${CLASSES}/Alpha.cls-meta.xml`, '<ApexClass/>\n')
    const out = value<{ branch: string; committed: string[]; changeList: string[]; commit: string; push: { status: string } }>(
      await dispatch(commitToUserStory, { project: 'App', storyId: 'US-0001', changes: ['ApexClass:Alpha'], message: 'Add Alpha' }, extra, deps),
    )
    expect(out).toMatchObject({ branch: 'feature/US-0001', committed: ['ApexClass:Alpha'], changeList: ['ApexClass:Alpha'], push: { status: 'no_remote' } })
    expect(await g(root, ['rev-parse', 'feature/US-0001'])).toBe(out.commit)
    expect(await g(root, ['log', '-1', '--format=%s', 'feature/US-0001'])).toBe('US-0001: Add Alpha')
  })

  it('refuses a deleted Local_Change and commits nothing', async () => {
    value(await dispatch(createUserStory, { project: 'App', title: 'Remove Base' }, extra, deps))
    const mainTip = await g(root, ['rev-parse', 'feature/US-0001'])
    await unlink(path.join(root, ...`${CLASSES}/Base.cls`.split('/')))
    await unlink(path.join(root, ...`${CLASSES}/Base.cls-meta.xml`.split('/')))
    const error = errorOf(
      await dispatch(commitToUserStory, { project: 'App', storyId: 'US-0001', changes: ['ApexClass:Base'], message: 'Remove' }, extra, deps),
    )
    expect(error.errorCode).toBe('invalid_input')
    expect(error.details).toMatchObject({ ids: ['ApexClass:Base'] })
    expect(await g(root, ['rev-parse', 'feature/US-0001'])).toBe(mainTip)
  })
})
