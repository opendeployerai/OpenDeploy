import { memoryOrgDetailService } from '../org-details/testing'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resetConfigForTests } from '@/lib/config'
import { setOrgDetailServiceForTests } from '@/lib/org-details/service'
import { createOrgRegistry } from '@/lib/environments/registry'
import {
  OrgGatewayError,
  resetOrgGatewayForTests,
  setOrgGatewayForTests,
  type OrgGateway,
  type ProjectRetrieveInput,
  type RetrieveResult,
} from '@/lib/salesforce'
import { CliOrgGateway } from '@/lib/salesforce/cli-gateway'
import { resetSfLocationForTests } from '@/lib/salesforce/cli-locate'
import { REDACTED } from '@/lib/salesforce/redact'
import { parseManifest, SampleOrgGateway } from '@/lib/salesforce/sample-gateway'
import { stagingRoot } from '@/lib/salesforce/staging'
import { resetStorageForTests, setStorageForTests, type Environment, type OrgSourceMode } from '@/lib/storage'
import { MemoryStorage } from '@/lib/storage/memory'
import { createProjectRetrieveService, type ProjectRetrieveService } from './retrieve'
import { buildSnapshot } from './snapshot'
import type { LocalProject, RetrieveSnapshot } from './types'

const PACKAGE_DIRS = [
  { path: 'force-app', default: true },
  { path: 'other-app', default: false },
]
const SESSION = '00D000000000001!AQ0AQFakeSessionIdThatLooksRealEnough1234567890abcdef'

/** A sample gateway that can fail a project retrieve after writing part of it, like a CLI that dies midway. */
class FlakyGateway extends SampleOrgGateway {
  failAfterWrite = false
  calls: ProjectRetrieveInput[] = []

  override async retrieveToProject(input: ProjectRetrieveInput): Promise<RetrieveResult> {
    this.calls.push(input)
    const result = await super.retrieveToProject(input)
    if (this.failAfterWrite) {
      throw new OrgGatewayError({
        kind: 'command_failed',
        name: 'RetrieveFailed',
        message: `Retrieve failed for session ${SESSION}`,
      })
    }
    return result
  }
}

let clockMs: number
const now = () => new Date(clockMs)
let dataDir: string
let root: string
let storage: MemoryStorage
let gateway: FlakyGateway
let project: LocalProject
let dev: Environment

async function put(rel: string, content: string): Promise<void> {
  const abs = path.join(root, rel)
  await mkdir(path.dirname(abs), { recursive: true })
  await writeFile(abs, content)
}

/** Every file and folder under the project, with file contents, for before/after comparisons. */
async function tree(dir = root): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    const abs = path.join(entry.parentPath, entry.name)
    const rel = path.relative(dir, abs).split(path.sep).join('/')
    out[rel] = entry.isDirectory() ? '<dir>' : await readFile(abs, 'utf8')
  }
  return out
}

function service(overrides: { gateway?: OrgGateway; mode?: OrgSourceMode } = {}): ProjectRetrieveService {
  const gw = overrides.gateway ?? gateway
  const mode = overrides.mode ?? 'sample'
  const orgRegistry = createOrgRegistry({ storage: () => storage, gateway: async () => gw, mode: () => mode, now: () => clockMs })
  return createProjectRetrieveService({
    storage: () => storage,
    gateway: async () => gw,
    orgRegistry: () => orgRegistry,
    mode: () => mode,
    now,
    dataDir: () => dataDir,
    jobs: new Map(),
  })
}

async function startAndWait(svc: ProjectRetrieveService, input: Parameters<ProjectRetrieveService['start']>[0]) {
  const started = await svc.start(input)
  if (!started.ok) throw new Error(`${started.reason}: ${started.message}`)
  expect(started.job.status).toBe('running')
  return started.done
}

beforeEach(async () => {
  clockMs = Date.parse('2026-05-04T12:00:00.000Z')
  setOrgDetailServiceForTests()
  storage = new MemoryStorage({ now })
  setStorageForTests(storage)
  gateway = new FlakyGateway({ now: () => clockMs })
  setOrgGatewayForTests(gateway)
  dataDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'od-retrieve-data-')))
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'od-retrieve-proj-')))
  await put('sfdx-project.json', JSON.stringify({ packageDirectories: PACKAGE_DIRS }))
  await put('force-app/main/default/classes/Existing.cls', 'class Existing {}')
  await put('other-app/main/default/classes/Other.cls', 'class Other {}')
  project = await storage.projects.create({ mode: 'sample', label: 'Proj', root, defaultPackageDir: 'force-app' })
  dev = await storage.environments.create({
    username: 'sample-dev@opendeploy.sample',
    alias: 'sample-dev',
    label: 'Dev',
    orgType: 'sandbox',
    instanceUrl: null,
    mode: 'sample',
  })
})

afterEach(async () => {
  resetStorageForTests()
  resetOrgGatewayForTests()
  await rm(root, { recursive: true, force: true })
  await rm(dataDir, { recursive: true, force: true })
})

async function devChangeIds(count: number): Promise<string[]> {
  const listed = await service().listChanges({ projectId: project.id, sourceEnvId: dev.id })
  if (!listed.ok) throw new Error(listed.message)
  return listed.listing.changes.filter((c) => c.kind !== 'deleted').slice(0, count).map((c) => c.id)
}

describe('Project_Retrieve in sample mode', () => {
  it('lists the source Environment Changes through the Change_Finder (R3.1)', async () => {
    const listed = await service().listChanges({ projectId: project.id, sourceEnvId: dev.id })
    expect(listed.ok).toBe(true)
    if (!listed.ok) return
    const direct = await gateway.listChanges('sample-dev@opendeploy.sample', { windowDays: 30, now: now() })
    expect(listed.listing.changes.map((c) => c.id)).toEqual(direct.changes.map((c) => c.id))
  })

  it('writes into the default Package_Directory and saves a Retrieve_Snapshot on success (R3.2, R3.4, R3.7, R16.4)', async () => {
    const ids = await devChangeIds(2)
    const otherBefore = await tree(path.join(root, 'other-app'))

    clockMs += 5_000
    const job = await startAndWait(service(), { projectId: project.id, sourceEnvId: dev.id, selection: { kind: 'changes', changeIds: ids } })

    expect(job.status).toBe('succeeded')
    expect(job.componentIds).toEqual([...ids].sort())
    expect(job.files.length).toBeGreaterThan(0)
    for (const file of job.files) expect(file.startsWith('force-app/main/default/')).toBe(true)
    for (const file of job.files) expect(existsSync(path.join(root, file))).toBe(true)
    expect(await tree(path.join(root, 'other-app'))).toEqual(otherBefore)
    expect(gateway.calls[0]).toMatchObject({ projectRoot: root, defaultPackageDir: 'force-app', org: dev.username })

    const snapshot = await storage.retrieveSnapshots.get(project.id)
    expect(snapshot).toEqual<RetrieveSnapshot>({
      projectId: project.id,
      sourceEnvId: dev.id,
      sourceLabel: 'Dev',
      componentIds: [...ids].sort(),
      files: (await buildSnapshot(root, PACKAGE_DIRS)).files,
      finishedAt: new Date(clockMs).toISOString(),
    })
    expect(snapshot!.files.map((f) => f.path)).toContain('other-app/main/default/classes/Other.cls')
    // The backup folder is removed afterwards.
    expect(existsSync(path.join(stagingRoot(dataDir), job.id))).toBe(false)
  })

  it('retrieves whole metadata types and manifests (R3.3)', async () => {
    const byType = await startAndWait(service(), {
      projectId: project.id,
      sourceEnvId: dev.id,
      selection: { kind: 'types', metadataTypes: ['ApexClass'] },
    })
    expect(byType.status).toBe('succeeded')
    expect(byType.componentIds.length).toBeGreaterThan(0)
    expect(byType.componentIds.every((id) => id.startsWith('ApexClass:'))).toBe(true)

    const [first] = byType.componentIds
    await put(
      'manifest/package.xml',
      `<Package><types><members>${first.split(':')[1]}</members><name>ApexClass</name></types></Package>`,
    )
    const byManifest = await startAndWait(service(), {
      projectId: project.id,
      sourceEnvId: dev.id,
      selection: { kind: 'manifest', manifestPath: 'manifest/package.xml' },
    })
    expect(byManifest.status).toBe('succeeded')
    expect(byManifest.componentIds).toEqual([first])
  })

  it('on failure returns the redacted message and leaves files and baseline unchanged (R3.5)', async () => {
    const ids = await devChangeIds(2)
    const baseline: RetrieveSnapshot = {
      projectId: project.id,
      sourceEnvId: dev.id,
      sourceLabel: 'Dev',
      componentIds: ['ApexClass:Existing'],
      files: [],
      finishedAt: '2026-01-01T00:00:00.000Z',
    }
    await storage.retrieveSnapshots.save(baseline)
    // A file the retrieve will overwrite, so the restore has something to put back.
    const job0 = await startAndWait(service(), { projectId: project.id, sourceEnvId: dev.id, selection: { kind: 'changes', changeIds: ids } })
    await storage.retrieveSnapshots.save(baseline)
    const overwritten = job0.files[0]
    await put(overwritten, 'local edit')
    const before = await tree()

    gateway.failAfterWrite = true
    const job = await startAndWait(service(), { projectId: project.id, sourceEnvId: dev.id, selection: { kind: 'changes', changeIds: ids } })

    expect(job.status).toBe('failed')
    expect(job.message).toContain('Retrieve failed for session')
    expect(job.message).toContain(REDACTED)
    expect(job.message).not.toContain(SESSION)
    expect(job.filesUnchanged).toBe(true)
    expect(await tree()).toEqual(before)
    expect(await storage.retrieveSnapshots.get(project.id)).toEqual(baseline)
  })

  it('removes files and folders a failed retrieve added', async () => {
    const ids = await devChangeIds(3)
    const before = await tree()
    gateway.failAfterWrite = true
    const job = await startAndWait(service(), { projectId: project.id, sourceEnvId: dev.id, selection: { kind: 'changes', changeIds: ids } })
    expect(job.status).toBe('failed')
    expect(await tree()).toEqual(before)
    expect(await storage.retrieveSnapshots.get(project.id)).toBeNull()
  })

  it('refuses an unavailable project, an unknown change, a bad selection, and a second concurrent retrieve', async () => {
    const svc = service()
    const [id] = await devChangeIds(1)

    expect(await svc.start({ projectId: project.id, sourceEnvId: dev.id, selection: { kind: 'changes', changeIds: ['ApexClass:NotInDev'] } }))
      .toMatchObject({ ok: false, reason: 'unknown_changes', ids: ['ApexClass:NotInDev'] })
    expect(await svc.start({ projectId: project.id, sourceEnvId: dev.id, selection: { kind: 'types', metadataTypes: ['Report'] } }))
      .toMatchObject({ ok: false, reason: 'invalid_selection' })
    expect(await svc.start({ projectId: 'nope', sourceEnvId: dev.id, selection: { kind: 'changes', changeIds: [id] } }))
      .toMatchObject({ ok: false, reason: 'project_not_found' })

    const first = await svc.start({ projectId: project.id, sourceEnvId: dev.id, selection: { kind: 'changes', changeIds: [id] } })
    const second = await svc.start({ projectId: project.id, sourceEnvId: dev.id, selection: { kind: 'changes', changeIds: [id] } })
    expect(first.ok).toBe(true)
    expect(second).toMatchObject({ ok: false, reason: 'retrieve_running' })
    if (first.ok) {
      await first.done
      expect(svc.getJob(first.job.id)?.status).toBe('succeeded')
    }

    await rm(path.join(root, 'sfdx-project.json'))
    expect(await svc.start({ projectId: project.id, sourceEnvId: dev.id, selection: { kind: 'changes', changeIds: [id] } }))
      .toMatchObject({ ok: false, reason: 'project_unavailable', availability: 'not_a_project' })
    expect(gateway.calls).toHaveLength(1)
  })

  it('refuses an Environment that is unavailable or removed (R3.6)', async () => {
    const unauthorized = await storage.environments.create({
      username: 'gone@opendeploy.sample',
      alias: 'gone',
      label: 'Gone',
      orgType: 'sandbox',
      instanceUrl: null,
      mode: 'sample',
    })
    const selection = { kind: 'types' as const, metadataTypes: ['ApexClass'] }
    const svc = service()
    expect(await svc.start({ projectId: project.id, sourceEnvId: unauthorized.id, selection })).toMatchObject({
      ok: false,
      reason: 'environment_unavailable',
      loginCommand: 'sf org login web --alias gone --instance-url https://test.salesforce.com',
    })
    expect(await svc.listChanges({ projectId: project.id, sourceEnvId: unauthorized.id })).toMatchObject({
      ok: false,
      reason: 'environment_unavailable',
    })
    await storage.environments.remove(unauthorized.id)
    expect(await svc.start({ projectId: project.id, sourceEnvId: unauthorized.id, selection })).toMatchObject({
      ok: false,
      reason: 'environment_removed',
    })
    expect(gateway.calls).toHaveLength(0)
  })
})

describe('parseManifest', () => {
  it('reads each types block', () => {
    expect(
      parseManifest(
        '<Package><types><members>A</members><members>*</members><name>ApexClass</name></types><types><name>Flow</name></types></Package>',
      ),
    ).toEqual([
      { type: 'ApexClass', members: ['A', '*'] },
      { type: 'Flow', members: [] },
    ])
  })
})

describe('Project_Retrieve with the CLI gateway', () => {
  // Runs against test/fixtures/fake-sf-gateway.mjs, which can write files before it fails.
  const FAKE_SF = path.resolve(__dirname, '../../test/fixtures/fake-sf-gateway.mjs')
  const saved = { sfPath: process.env.OPENDEPLOY_SF_PATH, scenario: process.env.FAKE_SF_SCENARIO }

  afterAll(() => {
    for (const [key, value] of [
      ['OPENDEPLOY_SF_PATH', saved.sfPath],
      ['FAKE_SF_SCENARIO', saved.scenario],
    ] as const) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    resetConfigForTests()
    resetSfLocationForTests()
  })

  async function cliSetup(scenario: Record<string, unknown>) {
    const file = path.join(dataDir, 'scenario.json')
    await writeFile(file, JSON.stringify({ 'org list': { fixture: 'org-list.json' }, ...scenario }))
    process.env.FAKE_SF_SCENARIO = file
    process.env.OPENDEPLOY_SF_PATH = FAKE_SF
    delete process.env.FAKE_SF_LOG
    resetConfigForTests()
    resetSfLocationForTests()
    const cliProject = await storage.projects.create({ mode: 'cli', label: 'Cli', root, defaultPackageDir: 'force-app' })
    const env = await storage.environments.create({
      username: 'dev@acme.example.sandbox',
      alias: 'acme-dev',
      label: 'Acme Dev',
      orgType: 'sandbox',
      instanceUrl: null,
      mode: 'cli',
    })
    const gw = new CliOrgGateway({ stagingRoot: stagingRoot(dataDir), orgDetails: memoryOrgDetailService() })
    return { svc: service({ gateway: gw, mode: 'cli' }), cliProject, env }
  }

  it('saves the snapshot after a successful in-place retrieve', async () => {
    const { svc, cliProject, env } = await cliSetup({
      'project retrieve start': {
        writes: [{ path: 'force-app/main/default/classes/New.cls', content: 'class New {}' }],
        json: {
          status: 0,
          result: { files: [{ type: 'ApexClass', fullName: 'New', state: 'Created', filePath: 'force-app/main/default/classes/New.cls' }] },
        },
      },
    })
    const job = await startAndWait(svc, { projectId: cliProject.id, sourceEnvId: env.id, selection: { kind: 'types', metadataTypes: ['ApexClass'] } })
    expect(job).toMatchObject({ status: 'succeeded', componentIds: ['ApexClass:New'], files: ['force-app/main/default/classes/New.cls'] })
    const snapshot = await storage.retrieveSnapshots.get(cliProject.id)
    expect(snapshot?.sourceEnvId).toBe(env.id)
    expect(snapshot?.files.map((f) => f.path)).toContain('force-app/main/default/classes/New.cls')
  })

  it('restores files the CLI wrote before it failed, and keeps the baseline', async () => {
    const { svc, cliProject, env } = await cliSetup({
      'project retrieve start': {
        writes: [
          { path: 'force-app/main/default/classes/Existing.cls', content: 'overwritten' },
          { path: 'force-app/main/default/lwc/half/half.js', content: 'partial' },
        ],
        json: { status: 1, name: 'RetrieveTimeout', message: `Retrieve timed out (${SESSION})` },
        exitCode: 1,
      },
    })
    const before = await tree()
    const job = await startAndWait(svc, { projectId: cliProject.id, sourceEnvId: env.id, selection: { kind: 'types', metadataTypes: ['ApexClass'] } })
    expect(job.status).toBe('failed')
    expect(job.message).toContain('Retrieve timed out')
    expect(job.message).not.toContain(SESSION)
    expect(job.error?.name).toBe('RetrieveTimeout')
    expect(await tree()).toEqual(before)
    expect(await storage.retrieveSnapshots.get(cliProject.id)).toBeNull()
  })
})
