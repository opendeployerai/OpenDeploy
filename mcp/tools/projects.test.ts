import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resetConfigForTests } from '@/lib/config'
import { createOrgRegistry } from '@/lib/environments/registry'
import type { RepoResult } from '@/lib/git/repo'
import type { WorkingTreeStatus } from '@/lib/git/status'
import { createLocalChangesService } from '@/lib/projects/local-changes'
import { getProjectLock } from '@/lib/projects/lock'
import { createProjectRegistry } from '@/lib/projects/registry'
import { createProjectRetrieveService } from '@/lib/projects/retrieve'
import { buildSnapshot } from '@/lib/projects/snapshot'
import type { LocalProject } from '@/lib/projects/types'
import { resetSfLocationForTests } from '@/lib/salesforce/cli-locate'
import { SampleOrgGateway } from '@/lib/salesforce/sample-gateway'
import { resetStorageForTests, setStorageForTests } from '@/lib/storage'
import { MemoryStorage } from '@/lib/storage/memory'
import type { AgentAccessLevel } from '../access/levels'
import { createAgentJobService } from '../jobs/service'
import { type DispatchDeps, type DispatchExtra, dispatch, type ToolCallResult } from '../pipeline'
import { createSessionLimiter } from '../rate-limit'
import { RESULT_CAP_BYTES } from '../results'
import { inputJsonSchema, outputJsonSchema } from '../schema'
import type { McpServices } from '../services'
import { ANNOTATION_KEYS, type AnyToolDefinition, type ElicitationPort } from '../tool'
import { TOOL_CATALOG } from './index'
import {
  createProject,
  FILE_SERVE_MAX_BYTES,
  listLocalChanges,
  listProjects,
  projectTools,
  readProjectFile,
  registerProject,
  retrieveToProject,
} from './projects'

const FAKE_SF = path.resolve(__dirname, '../../test/fixtures/fake-sf.mjs')
const savedEnv = { sfPath: process.env.OPENDEPLOY_SF_PATH, dataDir: process.env.OPENDEPLOY_DATA_DIR }
const SESSION = '00D000000000001!AQ0AQFakeSessionIdThatLooksRealEnough1234567890abcdef'
const noElicit: ElicitationPort = { supported: false, request: () => Promise.reject(new Error('no elicitation')) }
const CLS = 'force-app/main/default/classes'

let tmp: string
let dataDir: string
let storage: MemoryStorage
let clock: number
let extra: DispatchExtra
let deps: DispatchDeps
let services: McpServices
let gitStatus: WorkingTreeStatus | null

function value<T>(result: ToolCallResult): T {
  expect(result.isError, JSON.stringify(result.structuredContent)).toBeUndefined()
  return result.structuredContent as T
}

function errorOf(result: ToolCallResult) {
  expect(result.isError).toBe(true)
  return result.structuredContent as { errorCode: string; message: string; nextAction: string; details?: Record<string, unknown> }
}

async function put(root: string, rel: string, content: string | Buffer): Promise<void> {
  const abs = path.join(root, rel)
  await mkdir(path.dirname(abs), { recursive: true })
  await writeFile(abs, content)
}

/** A Salesforce DX project folder on disk. */
async function dxFolder(name: string, parent = tmp): Promise<string> {
  const root = path.join(parent, name)
  await put(root, 'sfdx-project.json', JSON.stringify({ packageDirectories: [{ path: 'force-app', default: true }] }))
  await put(root, `${CLS}/Existing.cls`, 'public class Existing {}')
  return root
}

/** A registered project with a stored level, as the screens would leave it. */
async function addProject(label: string, level: AgentAccessLevel | null): Promise<LocalProject> {
  const root = await dxFolder(label.toLowerCase())
  const project = await storage.projects.create({ mode: 'sample', label, root, defaultPackageDir: 'force-app' })
  if (level) await storage.accessLevels.set('project', project.id, level)
  return project
}

const call = (tool: AnyToolDefinition, args: Record<string, unknown>) => dispatch(tool, args, extra, deps)

beforeEach(async () => {
  tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'od-mcp-projects-')))
  dataDir = path.join(tmp, 'data')
  await mkdir(dataDir)
  process.env.OPENDEPLOY_SF_PATH = FAKE_SF
  process.env.OPENDEPLOY_DATA_DIR = dataDir
  resetConfigForTests()
  resetSfLocationForTests()

  clock = Date.parse('2026-03-01T12:00:00Z')
  storage = new MemoryStorage()
  // The process-wide Project_Lock reads its rows through getStorage().
  setStorageForTests(storage)
  await storage.agentSettings.set({ enabled: true })
  await storage.environments.create({
    username: 'sample-dev@opendeploy.sample',
    alias: 'sample-dev',
    label: 'Dev',
    orgType: 'sandbox',
    instanceUrl: null,
    mode: 'sample',
  })
  const envs = await storage.environments.list()
  await storage.accessLevels.set('environment', envs[0].id, 'full-with-approval')

  gitStatus = null
  const gateway = new SampleOrgGateway({ now: () => clock })
  const registry = createOrgRegistry({ storage: () => storage, gateway: async () => gateway, mode: () => 'sample', now: () => clock })
  const projects = createProjectRegistry({ storage: () => storage, mode: () => 'sample', dataDir: () => dataDir })
  services = {
    storage,
    registry,
    projects,
    retrieve: createProjectRetrieveService({
      storage: () => storage,
      gateway: async () => gateway,
      orgRegistry: () => registry,
      projects,
      mode: () => 'sample',
      now: () => new Date(clock),
      dataDir: () => dataDir,
      jobs: new Map(),
    }),
    localChanges: createLocalChangesService({ storage: () => storage, mode: () => 'sample' }),
    jobs: createAgentJobService({ storage: () => storage, mode: () => 'sample', stderr: () => {} }),
    // The Git_Runner seam: the Working_Tree_Status a project with Version_Control on reports.
    repo: {
      readStatus: async (): Promise<RepoResult<WorkingTreeStatus>> =>
        gitStatus ? { ok: true, value: gitStatus } : { ok: false, error: { kind: 'not_a_repo', message: 'not a repository' } },
    },
  } as unknown as McpServices

  extra = {
    session: {
      id: 'session-1',
      transport: 'stdio',
      client: { name: 'test-client', version: '1.0.0' },
      capabilities: undefined,
      limiter: createSessionLimiter({ now: () => clock }),
      elicit: noElicit,
    },
  }
  deps = {
    storage: () => storage,
    mode: () => 'sample',
    now: () => clock,
    services: () => services,
    serviceAvailable: () => true,
    settingsAddress: () => 'http://127.0.0.1:3000/settings/agent',
    outputCheck: 'throw',
    stderr: () => {},
  }
})

afterEach(async () => {
  resetStorageForTests()
  await rm(tmp, { recursive: true, force: true })
})

afterAll(() => {
  for (const [key, saved] of [
    ['OPENDEPLOY_SF_PATH', savedEnv.sfPath],
    ['OPENDEPLOY_DATA_DIR', savedEnv.dataDir],
  ] as const) {
    if (saved === undefined) delete process.env[key]
    else process.env[key] = saved
  }
  resetConfigForTests()
  resetSfLocationForTests()
})

describe('catalog', () => {
  it('registers the project tools with the annotations from the catalog table, all needing `projects`', () => {
    const expected: Record<string, [boolean, boolean, boolean, boolean]> = {
      list_projects: [true, false, true, false],
      create_project: [false, false, false, false],
      register_project: [false, false, false, false],
      retrieve_to_project: [false, true, false, true],
      list_local_changes: [true, false, true, false],
      read_project_file: [true, false, true, false],
    }
    const byName = new Map(TOOL_CATALOG.map((tool) => [tool.name, tool]))
    expect(projectTools.map((tool) => tool.name)).toEqual(Object.keys(expected))
    for (const [name, hints] of Object.entries(expected)) {
      const tool = byName.get(name)!
      expect(ANNOTATION_KEYS.map((key) => tool.annotations[key])).toEqual(hints)
      expect(tool.group).toBe('project')
      expect(tool.category).toBe(hints[0] ? 'read' : 'write-local')
      expect(tool.needs).toEqual(['projects'])
      expect(tool.description).toMatch(/Cannot start an Approval_Request/)
      expect(() => inputJsonSchema(tool.input)).not.toThrow()
      expect(() => outputJsonSchema(tool.output)).not.toThrow()
    }
  })
})

describe('not_available', () => {
  it('answers every project tool with not_available while the projects area is off', async () => {
    deps.serviceAvailable = (area) => area !== 'projects'
    services = { ...services, projects: null }
    const project = await addProject('Proj', 'full-with-approval')
    const args: Record<string, Record<string, unknown>> = {
      list_projects: {},
      create_project: { label: 'New', parentDir: tmp },
      register_project: { label: 'Again', root: project.root },
      retrieve_to_project: { project: 'Proj', environment: 'Dev', metadataTypes: ['ApexClass'] },
      list_local_changes: { project: 'Proj' },
      read_project_file: { project: 'Proj', path: `${CLS}/Existing.cls` },
    }
    for (const tool of projectTools) {
      const error = errorOf(await call(tool, args[tool.name]))
      expect(error.errorCode, tool.name).toBe('not_available')
      expect(error.details).toMatchObject({ area: 'projects' })
    }
  })
})

describe('list_projects', () => {
  it('lists accessible projects with level and availability, and hides `off` and level-less projects', async () => {
    const visible = await addProject('Visible', 'read-only')
    await addProject('Hidden', 'off')
    await addProject('NoLevel', null)
    const gone = await addProject('Gone', 'non-production')
    await rm(gone.root, { recursive: true, force: true })

    const out = value<{ projects: Array<Record<string, unknown>> }>(await call(listProjects, {}))
    expect(out.projects.map((p) => p.label)).toEqual(['Visible', 'Gone'])
    expect(out.projects[0]).toMatchObject({
      label: 'Visible',
      root: visible.root,
      defaultPackageDir: 'force-app',
      versionControl: false,
      available: true,
      unavailableReason: null,
      level: 'read-only',
    })
    expect(out.projects[1]).toMatchObject({ available: false, unavailableReason: 'missing_root', level: 'non-production' })
  })

  it('answers a call naming an `off` project as not_found', async () => {
    await addProject('Hidden', 'off')
    const error = errorOf(await call(readProjectFile, { project: 'Hidden', path: `${CLS}/Existing.cls` }))
    expect(error.errorCode).toBe('not_found')
  })
})

describe('register_project and create_project', () => {
  it('registers a DX folder and gives the agent-registered project full-with-approval', async () => {
    const root = await dxFolder('mine')
    const out = value<Record<string, unknown>>(await call(registerProject, { label: 'Mine', root }))
    expect(out).toMatchObject({ label: 'Mine', root, defaultPackageDir: 'force-app', level: 'full-with-approval' })
    const [stored] = await storage.projects.list({ mode: 'sample' })
    expect(await storage.accessLevels.get('project', stored.id)).toBe('full-with-approval')
    const listed = value<{ projects: Array<{ label: string; level: string }> }>(await call(listProjects, {}))
    expect(listed.projects).toEqual([expect.objectContaining({ label: 'Mine', level: 'full-with-approval' })])
  })

  it('refuses a folder inside the Data_Directory, even one that is a valid DX project', async () => {
    const inside = await dxFolder('nested', dataDir)
    const error = errorOf(await call(registerProject, { label: 'Inside', root: inside }))
    expect(error.errorCode).toBe('invalid_input')
    expect(error.details).toMatchObject({ fields: ['root'] })
    expect(error.message).toContain('data folder')
    expect(await storage.projects.list({ mode: 'sample' })).toEqual([])

    const created = errorOf(await call(createProject, { label: 'Inside', parentDir: dataDir }))
    expect(created.errorCode).toBe('invalid_input')
    expect(created.details).toMatchObject({ fields: ['parentDir'] })
  })

  it('applies the Project_Registry rules: not a DX project, duplicate label, root already registered', async () => {
    await mkdir(path.join(tmp, 'plain'))
    const notDx = errorOf(await call(registerProject, { label: 'Plain', root: path.join(tmp, 'plain') }))
    expect(notDx).toMatchObject({ errorCode: 'invalid_input', details: { fields: ['root'] } })
    expect(notDx.message).toContain('not a Salesforce DX project')

    const existing = await addProject('Taken', 'full-with-approval')
    const duplicate = errorOf(await call(registerProject, { label: 'taken', root: await dxFolder('other') }))
    expect(duplicate).toMatchObject({ errorCode: 'invalid_input', details: { fields: ['label'] } })

    const sameRoot = errorOf(await call(registerProject, { label: 'Second', root: existing.root }))
    expect(sameRoot).toMatchObject({ errorCode: 'invalid_input', details: { fields: ['root'] } })
  })

  it('creates a project through the CLI_Runner and gives it full-with-approval', async () => {
    const out = value<{ label: string; root: string; level: string }>(await call(createProject, { label: 'Fresh', parentDir: tmp }))
    expect(out).toMatchObject({ label: 'Fresh', root: path.join(tmp, 'Fresh'), level: 'full-with-approval' })
    expect(JSON.parse(await readFile(path.join(tmp, 'Fresh', 'sfdx-project.json'), 'utf8')).packageDirectories).toBeDefined()
    const [stored] = await storage.projects.list({ mode: 'sample' })
    expect(await storage.accessLevels.get('project', stored.id)).toBe('full-with-approval')
  })
})

describe('retrieve_to_project', () => {
  it('starts a retrieve job, writes into the default package directory, and releases the Project_Lock', async () => {
    const project = await addProject('Proj', 'full-with-approval')
    const out = value<{ jobId: string; kind: string; status: string; result: { componentCount: number; files: string[] } | null }>(
      await call(retrieveToProject, { project: 'Proj', environment: 'Dev', metadataTypes: ['ApexClass'] }),
    )
    expect(out.jobId).toMatch(/^job_/)
    expect(out.kind).toBe('retrieve')
    const view = (await services.jobs.wait(out.jobId, { timeoutMs: 10_000 }))!
    expect(view.job.status).toBe('succeeded')
    const files = (view.job.result as { files: string[] }).files
    expect(files.length).toBeGreaterThan(0)
    for (const file of files) expect(file.startsWith('force-app/')).toBe(true)
    expect(await storage.retrieveSnapshots.get(project.id)).not.toBeNull()
    expect(await getProjectLock().holder(project.id)).toBeNull()
  })

  it('refuses with working_tree_dirty and lists the package files with uncommitted changes (R12.4)', async () => {
    const project = await addProject('Proj', 'full-with-approval')
    await storage.projects.setVersionControl(project.id, true)
    const file = (p: string, worktree: 'M' | '?') => ({ path: p, index: ' ' as const, worktree, kind: worktree === '?' ? ('untracked' as const) : ('tracked' as const) })
    gitStatus = {
      currentBranch: 'main',
      upstream: null,
      ahead: 0,
      behind: 0,
      hasCommits: true,
      staged: [],
      changed: [file(`${CLS}/Existing.cls`, 'M'), file('README.md', 'M')],
      untracked: [file(`${CLS}/New.cls`, '?')],
    }
    const error = errorOf(await call(retrieveToProject, { project: 'Proj', environment: 'Dev', metadataTypes: ['ApexClass'] }))
    expect(error.errorCode).toBe('working_tree_dirty')
    expect(error.details?.files).toEqual([`${CLS}/Existing.cls`, `${CLS}/New.cls`])
    expect(await storage.agentJobs.listActive()).toEqual([])
    expect(await getProjectLock().holder(project.id)).toBeNull()
  })

  it('refuses with project_busy while another operation holds the Project_Lock', async () => {
    const project = await addProject('Proj', 'full-with-approval')
    const held = await getProjectLock().acquire(project.id, 'git.commit')
    expect(held.ok).toBe(true)
    try {
      const error = errorOf(await call(retrieveToProject, { project: 'Proj', environment: 'Dev', metadataTypes: ['ApexClass'] }))
      expect(error.errorCode).toBe('project_busy')
      expect(error.message).toContain('git.commit')
    } finally {
      if (held.ok) await held.release()
    }
  })

  it('needs exactly one selection, and a project the agent may change', async () => {
    await addProject('Proj', 'full-with-approval')
    await addProject('Locked', 'read-only')
    const none = errorOf(await call(retrieveToProject, { project: 'Proj', environment: 'Dev' }))
    expect(none.errorCode).toBe('invalid_input')
    const two = errorOf(await call(retrieveToProject, { project: 'Proj', environment: 'Dev', metadataTypes: ['ApexClass'], manifest: 'package.xml' }))
    expect(two.errorCode).toBe('invalid_input')
    const denied = errorOf(await call(retrieveToProject, { project: 'Locked', environment: 'Dev', metadataTypes: ['ApexClass'] }))
    expect(denied.errorCode).toBe('permission_denied')
  })
})

describe('list_local_changes', () => {
  it('reports no baseline before the first retrieve, then the changes against the Retrieve_Snapshot', async () => {
    const project = await addProject('Proj', 'read-only')
    const empty = value<{ baseline: unknown; items: unknown[] }>(await call(listLocalChanges, { project: 'Proj' }))
    expect(empty.baseline).toBeNull()
    expect(empty.items).toEqual([])

    const snapshot = await buildSnapshot(project.root, [{ path: 'force-app', default: true }])
    await storage.retrieveSnapshots.save({
      projectId: project.id,
      sourceEnvId: null,
      sourceLabel: 'Dev',
      componentIds: ['ApexClass:Existing'],
      files: snapshot.files,
      finishedAt: new Date(clock).toISOString(),
    })
    await put(project.root, `${CLS}/Existing.cls`, 'public class Existing { void x() {} }')
    await put(project.root, `${CLS}/Added.cls`, 'public class Added {}')

    const out = value<{ baseline: { kind: string; sourceLabel: string }; items: Array<{ id: string; class: string; selectable: boolean }>; total: number }>(
      await call(listLocalChanges, { project: 'Proj' }),
    )
    expect(out.baseline).toMatchObject({ kind: 'retrieve_snapshot', sourceLabel: 'Dev' })
    expect(out.items.map((c) => [c.id, c.class])).toEqual([
      ['ApexClass:Added', 'added'],
      ['ApexClass:Existing', 'modified'],
    ])

    const first = value<{ items: Array<{ id: string }>; nextCursor: string | null }>(await call(listLocalChanges, { project: 'Proj', limit: 1 }))
    const second = value<{ items: Array<{ id: string }>; nextCursor: string | null }>(
      await call(listLocalChanges, { project: 'Proj', limit: 1, cursor: first.nextCursor }),
    )
    expect([...first.items, ...second.items].map((c) => c.id)).toEqual(['ApexClass:Added', 'ApexClass:Existing'])
    expect(second.nextCursor).toBeNull()
  })
})

describe('read_project_file', () => {
  type FileOut = { path: string; content: string; offset: number; nextOffset: number | null; sizeBytes: number; truncated?: { fields: string[] } }

  it('returns the text of a project file', async () => {
    await addProject('Proj', 'read-only')
    const out = value<FileOut>(await call(readProjectFile, { project: 'Proj', path: `${CLS}/Existing.cls` }))
    expect(out).toMatchObject({ path: `${CLS}/Existing.cls`, content: 'public class Existing {}', offset: 0, nextOffset: null })
    expect(out.truncated).toBeUndefined()
  })

  it('refuses .git, .env*, and paths outside the project with path_not_allowed', async () => {
    const project = await addProject('Proj', 'read-only')
    await put(project.root, '.git/config', '[core]')
    await put(project.root, '.env.local', 'SECRET=1')
    await put(tmp, 'outside.txt', 'outside')
    for (const p of ['.git/config', '.GIT/config', '.env.local', '../outside.txt', path.join(tmp, 'outside.txt')]) {
      const error = errorOf(await call(readProjectFile, { project: 'Proj', path: p }))
      expect(error.errorCode, p).toBe('path_not_allowed')
    }
    expect(errorOf(await call(readProjectFile, { project: 'Proj', path: `${CLS}/Missing.cls` })).errorCode).toBe('not_found')
  })

  it('pages a large file by bytes and never serves past 256 KB', async () => {
    const project = await addProject('Proj', 'read-only')
    const text = Array.from({ length: 300 * 1024 }, (_, i) => String.fromCharCode(97 + (i % 26))).join('')
    await put(project.root, 'big.txt', text)

    let offset: number | null = 0
    let read = ''
    let pages = 0
    while (offset !== null) {
      const out: FileOut = value<FileOut>(await call(readProjectFile, { project: 'Proj', path: 'big.txt', offset, maxBytes: 60 * 1024 }))
      expect(out.offset).toBe(offset)
      expect(out.sizeBytes).toBe(text.length)
      expect(out.truncated?.fields).toEqual(['content'])
      read += out.content
      offset = out.nextOffset
      pages += 1
    }
    expect(pages).toBe(Math.ceil(FILE_SERVE_MAX_BYTES / (60 * 1024)))
    expect(read).toBe(text.slice(0, FILE_SERVE_MAX_BYTES))

    const past = value<FileOut>(await call(readProjectFile, { project: 'Proj', path: 'big.txt', offset: FILE_SERVE_MAX_BYTES }))
    expect(past).toMatchObject({ content: '', nextOffset: null })
    const tooBig = errorOf(await call(readProjectFile, { project: 'Proj', path: 'big.txt', maxBytes: 60 * 1024 + 1 }))
    expect(tooBig.errorCode).toBe('invalid_input')
  })

  it('shortens a page whose JSON escaping would pass the result cap, without losing bytes', async () => {
    const project = await addProject('Proj', 'read-only')
    const text = '"'.repeat(60 * 1024)
    await put(project.root, 'quotes.txt', text)
    const result = await call(readProjectFile, { project: 'Proj', path: 'quotes.txt', maxBytes: 60 * 1024 })
    const out = value<FileOut>(result)
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(RESULT_CAP_BYTES)
    expect(out.truncated).toBeUndefined()
    expect(out.nextOffset).toBe(out.content.length)
    let read = out.content
    let offset = out.nextOffset
    while (offset !== null) {
      const page: FileOut = value<FileOut>(await call(readProjectFile, { project: 'Proj', path: 'quotes.txt', offset, maxBytes: 60 * 1024 }))
      read += page.content
      offset = page.nextOffset
    }
    expect(read).toBe(text)
  })

  it('redacts secrets in the file text', async () => {
    const project = await addProject('Proj', 'read-only')
    await put(project.root, `${CLS}/Leaky.cls`, `// session ${SESSION}`)
    const result = await call(readProjectFile, { project: 'Proj', path: `${CLS}/Leaky.cls` })
    const out = value<FileOut>(result)
    expect(out.content).not.toContain(SESSION)
    expect(JSON.stringify(result)).not.toContain(SESSION)
  })
})
