/**
 * Integration tests for deployments whose Deployment_Source is a Local_Project
 * (R5.5, R6.2–R6.6, R12.1, R12.5): MemoryStorage, SampleOrgGateway, and a
 * temporary Salesforce DX project on disk. Org-to-org behaviour is covered,
 * unchanged, by service.test.ts.
 */
import { existsSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { listChanges } from '../changes/finder'
import { setOrgDetailServiceForTests } from '../org-details/service'
import { createOrgRegistry } from '../environments/registry'
import { readProjectChangeFiles } from '../projects/project-source'
import { createProjectRegistry } from '../projects/registry'
import type { LocalProject } from '../projects/types'
import { setOrgGatewayForTests, type JobInput } from '../salesforce'
import { compareChanges } from '../salesforce/compare'
import { SAMPLE_RUN_DURATION_MS, SampleOrgGateway } from '../salesforce/sample-gateway'
import { resetStorageForTests, setStorageForTests, type Environment } from '../storage'
import { MemoryStorage } from '../storage/memory'
import { createJobMonitor } from './job-monitor'
import { createDeploymentService, type DeploymentService } from './service'

/** The sample gateway, recording job starts and the files each job's source folder held at start. */
class RecordingGateway extends SampleOrgGateway {
  starts: { kind: 'deploy' | 'validate'; input: JobInput; files: Map<string, string> }[] = []
  retrievedFrom: string[] = []

  override async retrieve(org: string, changeIds: string[], outputDir: string) {
    this.retrievedFrom.push(org)
    return super.retrieve(org, changeIds, outputDir)
  }

  override async startDeploy(input: JobInput) {
    this.starts.push({ kind: 'deploy', input, files: await filesUnder(input.sourceDir) })
    return super.startDeploy(input)
  }

  override async startValidation(input: JobInput) {
    this.starts.push({ kind: 'validate', input, files: await filesUnder(input.sourceDir) })
    return super.startValidation(input)
  }
}

/** Every file under `dir`, keyed by `/`-separated relative path. */
async function filesUnder(dir: string): Promise<Map<string, string>> {
  const result = new Map<string, string>()
  const entries = await readdir(dir, { recursive: true, withFileTypes: true })
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const absolute = path.join(entry.parentPath, entry.name)
    result.set(path.relative(dir, absolute).split(path.sep).join('/'), await readFile(absolute, 'utf8'))
  }
  return result
}

let clockMs: number
const now = () => new Date(clockMs)
let storage: MemoryStorage
let gateway: RecordingGateway
let dataDir: string
let projectDir: string
let service: DeploymentService
let dev: Environment
let qa: Environment
let prod: Environment
let project: LocalProject
/** A Dev ApexClass and Flow id, written into the project's `force-app` folder. */
let changeIds: string[]

const monitor = () =>
  createJobMonitor({ storage: () => storage, gateway: async () => gateway, now: () => clockMs, dataDir: () => dataDir })

async function saveEnv(alias: string, label: string, orgType: Environment['orgType']): Promise<Environment> {
  return storage.environments.create({ username: `${alias}@opendeploy.sample`, alias, label, orgType, instanceUrl: null, mode: 'sample' })
}

/** Path of an Apex class body or a Flow file inside the project. */
const classFile = (changeId: string) => {
  const [type, name] = changeId.split(':')
  const [folder, ext] = type === 'ApexClass' ? ['classes', 'cls'] : ['flows', 'flow-meta.xml']
  return path.join(projectDir, 'force-app', 'main', 'default', folder, `${name}.${ext}`)
}

async function queuedProjectDeployment(target: Environment, name = 'From project') {
  const created = await service.create({ name, targetEnvId: target.id, source: { kind: 'project', projectId: project.id } })
  if (!created.ok) throw new Error(created.message)
  const selected = await service.saveSelection(created.deployment.id, changeIds)
  if (!selected.ok) throw new Error(selected.message)
  const queued = await service.queue(created.deployment.id)
  if (!queued.ok) throw new Error(queued.message)
  return queued.deployment
}

beforeEach(async () => {
  clockMs = Date.parse('2026-05-04T12:00:00.000Z')
  setOrgDetailServiceForTests()
  storage = new MemoryStorage({ now })
  setStorageForTests(storage)
  gateway = new RecordingGateway({ now: () => clockMs })
  setOrgGatewayForTests(gateway)
  dataDir = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-project-service-'))
  projectDir = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-project-root-'))

  const orgs = createOrgRegistry({ storage: () => storage, gateway: async () => gateway, mode: () => 'sample', now: () => clockMs })
  const projects = createProjectRegistry({ storage: () => storage, mode: () => 'sample', dataDir: () => dataDir })
  service = createDeploymentService({
    storage: () => storage,
    gateway: async () => gateway,
    registry: () => orgs,
    mode: () => 'sample',
    now,
    dataDir: () => dataDir,
    projects: () => projects,
  })
  dev = await saveEnv('sample-dev', 'Dev', 'sandbox')
  qa = await saveEnv('sample-qa', 'QA', 'sandbox')
  prod = await saveEnv('sample-prod', 'Production', 'production')

  // A DX project holding two Dev classes, laid out the way a retrieve writes them.
  await writeFile(
    path.join(projectDir, 'sfdx-project.json'),
    JSON.stringify({ packageDirectories: [{ path: 'force-app', default: true }], sourceApiVersion: '62.0' }),
  )
  const { changes } = await listChanges(dev.id, { now })
  changeIds = changes
    .filter((change) => change.kind !== 'deleted' && (change.type === 'ApexClass' || change.type === 'Flow'))
    .slice(0, 2)
    .map((change) => change.id)
  expect(changeIds).toHaveLength(2)
  await new SampleOrgGateway().retrieve('sample-dev', changeIds, path.join(projectDir, 'force-app'))

  const registered = await projects.register({ root: projectDir, label: 'Alpha' })
  if (!registered.ok) throw new Error(registered.message)
  project = registered.project
  gateway.retrievedFrom = []
})

afterEach(async () => {
  setOrgDetailServiceForTests()
  setOrgGatewayForTests(null)
  resetStorageForTests()
  await rm(dataDir, { recursive: true, force: true })
  await rm(projectDir, { recursive: true, force: true })
})

describe('project-source deployments', () => {
  it('create → compare → validate → start → monitor → succeeded, deploying a staging copy of the project files', async () => {
    const deployment = await queuedProjectDeployment(qa)
    // R6.1, R12.5: the source is recorded and the project label is snapshotted.
    expect(deployment).toMatchObject({
      source: { kind: 'project', projectId: project.id, projectLabel: 'Alpha' },
      sourceLabel: 'Alpha',
      sourceUsername: 'Alpha',
      targetEnvId: qa.id,
      changes: changeIds.map((id) => ({ id, type: id.split(':')[0], kind: 'changed' })),
    })

    // Compare: the project files are the source side; only the target org is retrieved (R5.1).
    const comparison = await compareChanges(
      { sourceOrg: deployment.sourceUsername, targetOrg: deployment.targetUsername, changeIds },
      { gateway, dataDir, source: (ids) => readProjectChangeFiles(project.root, [{ path: 'force-app', default: true }], ids) },
    )
    expect(gateway.retrievedFrom).toEqual([qa.username])
    for (const result of comparison) expect(['new', 'modified', 'unchanged']).toContain(result.status)

    const validated = await service.validate(deployment.id)
    if (!validated.ok) throw new Error(validated.message)
    expect(validated.checks.every((check) => check.passed)).toBe(true)
    clockMs += SAMPLE_RUN_DURATION_MS
    await monitor().tick()
    expect((await storage.deployments.get(deployment.id))?.validation.status).toBe('succeeded')

    // Edit the live tree after the copy: the deploy must use what was on disk at start.
    const projectFiles = await filesUnder(path.join(projectDir, 'force-app'))
    const started = await service.start(deployment.id)
    if (!started.ok) throw new Error(started.message)
    expect(started.plan).toBe('deploy')
    await writeFile(classFile(changeIds[0]), 'edited during the run\n')

    // R6.2: both jobs ran from a Staging_Project copy, never the Project_Root.
    expect(gateway.starts.map((start) => start.kind)).toEqual(['validate', 'deploy'])
    for (const start of gateway.starts) {
      expect(path.relative(project.root, start.input.sourceDir).startsWith('..')).toBe(true)
      expect(start.files).toEqual(projectFiles)
    }
    expect(gateway.retrievedFrom).toEqual([qa.username])

    clockMs += SAMPLE_RUN_DURATION_MS
    await monitor().tick()
    const finished = await storage.deployments.get(deployment.id)
    expect(finished?.status).toBe('succeeded')
    expect(existsSync(path.join(dataDir, 'staging', deployment.id))).toBe(false)

    // R12.5: org and project deployments share one list.
    const fromOrg = await service.create({ name: 'From org', sourceEnvId: dev.id, targetEnvId: qa.id })
    if (!fromOrg.ok) throw new Error(fromOrg.message)
    const listed = await storage.deployments.list({ mode: 'sample' })
    expect(listed.map((d) => d.source.kind).sort()).toEqual(['org', 'project'])
  })

  it('an edit after a production validation makes the run gate report validation_stale (R6.4)', async () => {
    const deployment = await queuedProjectDeployment(prod)
    const validated = await service.validate(deployment.id)
    if (!validated.ok) throw new Error(validated.message)
    clockMs += SAMPLE_RUN_DURATION_MS
    await monitor().tick()
    expect((await storage.deployments.get(deployment.id))?.validation.status).toBe('succeeded')

    await writeFile(classFile(changeIds[1]), 'public class Changed {}\n')
    const blocked = await service.start(deployment.id, { typedLabel: 'Production' })
    expect(blocked).toMatchObject({ ok: false, reason: 'gate_failed', reasons: ['validation_stale'] })
    expect((await storage.deployments.get(deployment.id))?.status).toBe('queued')
  })

  it('a current production validation passes the gate and uses quick deploy when eligible (R6.4)', async () => {
    const deployment = await queuedProjectDeployment(prod)
    const validated = await service.validate(deployment.id)
    if (!validated.ok) throw new Error(validated.message)
    clockMs += SAMPLE_RUN_DURATION_MS
    await monitor().tick()
    const stored = (await storage.deployments.get(deployment.id))!
    expect(stored.validation.testLevel).toBe('RunLocalTests')

    const started = await service.start(deployment.id, { typedLabel: 'Production' })
    if (!started.ok) throw new Error(started.message)
    expect(started.plan).toBe(stored.validation.quickDeployEligible ? 'quick' : 'deploy')
    clockMs += SAMPLE_RUN_DURATION_MS
    await monitor().tick()
    expect((await storage.deployments.get(deployment.id))?.status).toBe('succeeded')
  })

  it('blocks validate and start, listing the missing ids, when a selected component has no files (R6.5)', async () => {
    const deployment = await queuedProjectDeployment(qa)
    const missingId = changeIds[1]
    await rm(classFile(missingId))
    await rm(`${classFile(missingId)}-meta.xml`, { force: true })

    const validated = await service.validate(deployment.id)
    expect(validated).toMatchObject({ ok: false, reason: 'missing_changes', ids: [missingId] })
    expect(validated.ok ? '' : validated.message).toContain(missingId)

    const started = await service.start(deployment.id)
    expect(started).toMatchObject({ ok: false, reason: 'missing_changes', ids: [missingId] })
    const stored = await storage.deployments.get(deployment.id)
    expect(stored).toMatchObject({ status: 'queued', validation: { status: 'none' } })
    expect(gateway.starts).toEqual([])
  })

  it('blocks validate and start when the project folder is gone (R1.7, R6.5)', async () => {
    const deployment = await queuedProjectDeployment(qa)
    await rm(projectDir, { recursive: true, force: true })

    expect(await service.validate(deployment.id)).toMatchObject({ ok: false, reason: 'project_unavailable', cause: 'missing_root' })
    expect(await service.start(deployment.id)).toMatchObject({ ok: false, reason: 'project_unavailable', cause: 'missing_root' })
    expect((await storage.deployments.get(deployment.id))?.status).toBe('queued')
  })

  it('rejects a selection with ids that have no files in the project', async () => {
    const created = await service.create({ name: 'P', targetEnvId: qa.id, source: { kind: 'project', projectId: project.id } })
    if (!created.ok) throw new Error(created.message)
    expect(await service.saveSelection(created.deployment.id, [changeIds[0], 'ApexClass:Nope'])).toMatchObject({
      ok: false,
      reason: 'unknown_changes',
      ids: ['ApexClass:Nope'],
    })
  })

  it('refuses an unknown project and an unknown promotion source on create', async () => {
    expect(
      await service.create({ name: 'P', targetEnvId: qa.id, source: { kind: 'project', projectId: 'missing' } }),
    ).toMatchObject({ ok: false, reason: 'project_unavailable', cause: 'removed' })
    expect(
      await service.create({
        name: 'P',
        targetEnvId: qa.id,
        source: { kind: 'promotion', projectId: project.id, promotionId: 'P0001', worktree: projectDir },
      }),
    ).toMatchObject({ ok: false, reason: 'project_unavailable', cause: 'removed' })
  })
})
