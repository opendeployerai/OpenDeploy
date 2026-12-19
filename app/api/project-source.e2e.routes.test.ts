/**
 * Sample-mode end-to-end test for a project-source deployment (R3.2, R3.4, R4.1, R5.1, R6.2, R6.3, R12.1, R12.5).
 *
 * Drives the real route handlers in the order the screens call them, against MemoryStorage, a temp
 * Local_Project, the SampleOrgGateway with a controllable clock, and a Job_Monitor ticked with that clock.
 * No Salesforce CLI process is started. A new project is registered rather than created because
 * `create` runs `sf project generate`.
 */
import { mkdtemp, realpath, rm, unlink, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { setOrgDetailServiceForTests } from '@/lib/org-details/service'
import { resetConfigForTests } from '@/lib/config'
import { createJobMonitor, POLL_INTERVAL_MS, type JobMonitor } from '@/lib/deployments/job-monitor'
import { resetOrgRegistryForTests } from '@/lib/environments/registry'
import { clearRetrieveJobsForTests, getProjectRetrieveService } from '@/lib/projects/retrieve'
import { resetOrgGatewayForTests, setOrgGatewayForTests } from '@/lib/salesforce'
import { SAMPLE_RUN_DURATION_MS, SampleOrgGateway } from '@/lib/salesforce/sample-gateway'
import { stagingRoot } from '@/lib/salesforce/staging'
import { resetStorageForTests, setStorageForTests } from '@/lib/storage'
import { MemoryStorage } from '@/lib/storage/memory'

import * as cancelRoute from './deployments/[id]/cancel/route'
import * as diffRoute from './deployments/[id]/diff/route'
import * as deploymentRoute from './deployments/[id]/route'
import * as queueRoute from './deployments/[id]/queue/route'
import * as selectionRoute from './deployments/[id]/selection/route'
import * as startRoute from './deployments/[id]/start/route'
import * as validateRoute from './deployments/[id]/validate/route'
import * as deploymentsRoute from './deployments/route'
import * as environmentsRoute from './environments/route'
import * as projectsRoute from './projects/route'
import * as projectChangesRoute from './projects/[id]/changes/route'
import * as retrieveRoute from './projects/[id]/retrieve/route'
import * as retrieveChangesRoute from './projects/[id]/retrieve/changes/route'

const BASE = 'http://127.0.0.1:3000'

type DeploymentBody = {
  id: string
  status: string
  source: { kind: string; projectLabel?: string }
  sourceLabel: string
  validation: { status: string; selectionHash?: string }
  currentSelectionHash?: string
  steps: { state: string }[]
}

let clockMs: number
let dataDir: string
let projectDir: string
let monitor: JobMonitor
let storage: MemoryStorage
const previousEnv: Record<string, string | undefined> = {}

let dev: { id: string }
let qa: { id: string }
let prod: { id: string }
let projectId: string
let changeIds: string[]

function ctx(id: string) {
  return { params: Promise.resolve({ id }) }
}

function req(method: string, url: string, body?: unknown): Request {
  const headers: Record<string, string> = { host: '127.0.0.1:3000' }
  if (method !== 'GET') headers.origin = BASE
  if (body !== undefined) headers['content-type'] = 'application/json'
  return new Request(`${BASE}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
}

async function advance(ms: number): Promise<void> {
  for (let elapsed = 0; elapsed < ms; elapsed += 1000) {
    clockMs += 1000
    await monitor.tick()
  }
}

async function getDeployment(id: string): Promise<DeploymentBody> {
  const response = await deploymentRoute.GET(req('GET', `/api/deployments/${id}`), ctx(id))
  expect(response.status).toBe(200)
  return (await response.json()).deployment
}

async function waitFor(id: string, done: (d: DeploymentBody) => boolean): Promise<DeploymentBody> {
  for (let elapsed = 0; elapsed <= 2 * SAMPLE_RUN_DURATION_MS + POLL_INTERVAL_MS; elapsed += 1000) {
    const deployment = await getDeployment(id)
    if (done(deployment)) return deployment
    await advance(1000)
  }
  throw new Error(`Deployment ${id} did not reach the expected state.`)
}

async function saveEnv(alias: string, label: string): Promise<{ id: string }> {
  const response = await environmentsRoute.POST(req('POST', '/api/environments', { username: `${alias}@opendeploy.sample`, label }))
  expect(response.status).toBe(201)
  return (await response.json()).environment
}

/** The file of an Apex class or Flow id inside the project. */
function fileOf(changeId: string): string {
  const [type, name] = changeId.split(':')
  const [folder, ext] = type === 'ApexClass' ? ['classes', 'cls'] : ['flows', 'flow-meta.xml']
  return path.join(projectDir, 'force-app', 'main', 'default', folder, `${name}.${ext}`)
}

async function createQueued(target: { id: string }, name: string): Promise<string> {
  const created = await deploymentsRoute.POST(req('POST', '/api/deployments', { name, targetEnvId: target.id, source: { kind: 'project', projectId } }))
  expect(created.status).toBe(201)
  const { id } = (await created.json()).deployment
  expect((await selectionRoute.PUT(req('PUT', `/api/deployments/${id}/selection`, { changeIds }), ctx(id))).status).toBe(200)
  expect((await queueRoute.POST(req('POST', `/api/deployments/${id}/queue`), ctx(id))).status).toBe(200)
  return id
}

async function validate(id: string): Promise<DeploymentBody> {
  const response = await validateRoute.POST(req('POST', `/api/deployments/${id}/validate`, {}), ctx(id))
  expect(response.status).toBe(202)
  return waitFor(id, (d) => d.validation.status !== 'running')
}

beforeEach(async () => {
  for (const key of ['OPENDEPLOY_ORG_SOURCE', 'OPENDEPLOY_DATA_DIR']) previousEnv[key] = process.env[key]
  dataDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'opendeploy-psrc-data-')))
  projectDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'opendeploy-psrc-root-')))
  process.env.OPENDEPLOY_ORG_SOURCE = 'sample'
  process.env.OPENDEPLOY_DATA_DIR = dataDir
  resetConfigForTests()
  resetOrgRegistryForTests()
  setOrgDetailServiceForTests()
  clearRetrieveJobsForTests()

  clockMs = Date.now()
  storage = new MemoryStorage()
  setStorageForTests(storage)
  const gateway = new SampleOrgGateway({ now: () => clockMs })
  setOrgGatewayForTests(gateway)
  monitor = createJobMonitor({
    storage: () => storage,
    gateway: async () => gateway,
    now: () => clockMs,
    dataDir: () => dataDir,
    log: () => undefined,
  })

  dev = await saveEnv('sample-dev', 'Dev')
  qa = await saveEnv('sample-qa', 'QA')
  prod = await saveEnv('sample-prod', 'Production')

  await writeFile(
    path.join(projectDir, 'sfdx-project.json'),
    JSON.stringify({ packageDirectories: [{ path: 'force-app', default: true }], sourceApiVersion: '62.0' }),
  )
  const registered = await projectsRoute.POST(req('POST', '/api/projects', { kind: 'register', root: projectDir, label: 'Alpha' }))
  expect(registered.status).toBe(201)
  projectId = (await registered.json()).project.id
})

afterEach(async () => {
  monitor.stop()
  resetOrgGatewayForTests()
  resetStorageForTests()
  resetOrgRegistryForTests()
  setOrgDetailServiceForTests()
  clearRetrieveJobsForTests()
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  resetConfigForTests()
  await rm(dataDir, { recursive: true, force: true })
  await rm(projectDir, { recursive: true, force: true })
})

/** Retrieve two Apex/Flow components from Dev into the project and wait for the job. */
async function retrieveFromDev(): Promise<void> {
  const listed = await retrieveChangesRoute.GET(
    req('GET', `/api/projects/${projectId}/retrieve/changes?sourceEnvId=${dev.id}&refresh=1`),
    ctx(projectId),
  )
  expect(listed.status).toBe(200)
  changeIds = ((await listed.json()).changes as { id: string; kind: string; type: string }[])
    .filter((c) => c.kind !== 'deleted' && (c.type === 'ApexClass' || c.type === 'Flow'))
    .slice(0, 2)
    .map((c) => c.id)
  expect(changeIds).toHaveLength(2)

  const started = await retrieveRoute.POST(req('POST', `/api/projects/${projectId}/retrieve`, { sourceEnvId: dev.id, changeIds }), ctx(projectId))
  expect(started.status).toBe(202)
  const { job } = await started.json()
  const service = getProjectRetrieveService()
  for (let i = 0; i < 400 && service.getJob(job.id)?.status === 'running'; i++) {
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  expect(service.getJob(job.id)?.status).toBe('succeeded')
  for (const id of changeIds) expect(existsSync(fileOf(id))).toBe(true)
}

describe('project-source deployment end to end', () => {
  it('retrieves, shows local changes, compares, validates, deploys to succeeded, and labels list rows', async () => {
    await retrieveFromDev()

    // Local_Changes are empty right after the retrieve, then show an edited file (R4.1).
    const clean = await (await projectChangesRoute.GET(req('GET', `/api/projects/${projectId}/changes?refresh=1`), ctx(projectId))).json()
    expect(clean).toMatchObject({ status: 'ok', baseline: { kind: 'retrieve_snapshot' }, changes: [] })
    await writeFile(fileOf(changeIds[0]), 'public class Edited {}\n')
    const dirty = await (await projectChangesRoute.GET(req('GET', `/api/projects/${projectId}/changes?refresh=1`), ctx(projectId))).json()
    expect(dirty.changes.map((c: { id: string }) => c.id)).toContain(changeIds[0])

    const id = await createQueued(qa, 'Project to QA')

    const diff = await (await diffRoute.GET(req('GET', `/api/deployments/${id}/diff`), ctx(id))).json()
    expect(diff.comparisons.map((c: { changeId: string }) => c.changeId)).toEqual(changeIds)
    for (const comparison of diff.comparisons) expect(['new', 'modified', 'unchanged']).toContain(comparison.status)

    const afterValidation = await validate(id)
    expect(afterValidation).toMatchObject({ status: 'queued', validation: { status: 'succeeded' } })

    const started = await startRoute.POST(req('POST', `/api/deployments/${id}/start`, {}), ctx(id))
    expect(started.status).toBe(202)
    expect((await started.json()).deployment).toMatchObject({ status: 'running', source: { kind: 'project', projectLabel: 'Alpha' } })

    const finished = await waitFor(id, (d) => d.status !== 'running')
    expect(finished.status).toBe('succeeded')
    expect(finished.steps.every((step) => step.state === 'done')).toBe(true)
    expect(existsSync(path.join(stagingRoot(dataDir), id))).toBe(false)

    // The list labels the project row and an org row (R12.1, R12.5).
    const orgCreated = await deploymentsRoute.POST(req('POST', '/api/deployments', { name: 'Org row', sourceEnvId: dev.id, targetEnvId: qa.id }))
    expect(orgCreated.status).toBe(201)
    const list = (await (await deploymentsRoute.GET()).json()).deployments as DeploymentBody[]
    const project = list.find((d) => d.id === id)!
    const org = list.find((d) => d.id !== id)!
    expect(project).toMatchObject({ status: 'succeeded', sourceLabel: 'Alpha', source: { kind: 'project' } })
    expect(org).toMatchObject({ sourceLabel: 'Dev', source: { kind: 'org' } })
  })

  it('refuses a production start once a selected file is edited after validation, then accepts a re-validation (R6.3)', async () => {
    await retrieveFromDev()
    const id = await createQueued(prod, 'Project to prod')

    expect(await validate(id)).toMatchObject({ validation: { status: 'succeeded' } })
    const fresh = await getDeployment(id)
    expect(fresh.currentSelectionHash).toBe(fresh.validation.selectionHash)

    await writeFile(fileOf(changeIds[0]), 'public class EditedAfterValidation {}\n')
    const stale = await getDeployment(id)
    expect(stale.currentSelectionHash).not.toBe(stale.validation.selectionHash)

    const refused = await startRoute.POST(req('POST', `/api/deployments/${id}/start`, { confirmLabel: 'Production' }), ctx(id))
    expect(refused.status).toBe(409)
    const body = await refused.json()
    expect(body.reasons.map((r: { code: string }) => r.code)).toContain('validation_stale')
    expect((await getDeployment(id)).status).toBe('queued')

    expect(await validate(id)).toMatchObject({ validation: { status: 'succeeded' } })
    const started = await startRoute.POST(req('POST', `/api/deployments/${id}/start`, { confirmLabel: 'Production' }), ctx(id))
    expect(started.status).toBe(202)
    expect((await waitFor(id, (d) => d.status !== 'running')).status).toBe('succeeded')
  })

  it('refuses to start with the missing ids when a selected file is deleted, and keeps the deployment queued (R6.2)', async () => {
    await retrieveFromDev()
    const id = await createQueued(qa, 'Missing files')
    // Remove every file of the second component: an Apex class also has a -meta.xml,
    // and the component only counts as missing once all of its files are gone.
    await unlink(fileOf(changeIds[1]))
    await rm(`${fileOf(changeIds[1])}-meta.xml`, { force: true })

    const start = await startRoute.POST(req('POST', `/api/deployments/${id}/start`, {}), ctx(id))
    expect(start.status).toBe(409)
    expect(await start.json()).toMatchObject({ code: 'missing_changes', ids: [changeIds[1]] })
    expect((await getDeployment(id)).status).toBe('queued')

    // The deployment can still be left alone without running anything.
    expect((await cancelRoute.POST(req('POST', `/api/deployments/${id}/cancel`), ctx(id))).status).toBeLessThan(500)
  })
})
