/**
 * Sample-mode route tests for the Retrieve_Job_Route, GET /api/projects/[id]/retrieve/[jobId] (R1.1, R1.2).
 *
 * Runs the real retrieve start route and job route against MemoryStorage, a temp Local_Project, and the
 * SampleOrgGateway. `retrieveToProject` is wrapped where a test needs a retrieve held open or failing.
 */
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { resetConfigForTests } from '@/lib/config'
import { resetOrgRegistryForTests } from '@/lib/environments/registry'
import { setOrgDetailServiceForTests } from '@/lib/org-details/service'
import { clearRetrieveJobsForTests, type ProjectRetrieveJob } from '@/lib/projects/retrieve'
import type { RetrieveJobView } from '@/lib/projects/retrieve-job-view'
import { resetOrgGatewayForTests, setOrgGatewayForTests } from '@/lib/salesforce'
import { SampleOrgGateway } from '@/lib/salesforce/sample-gateway'
import { resetStorageForTests, setStorageForTests } from '@/lib/storage'
import { MemoryStorage } from '@/lib/storage/memory'

import * as environmentsRoute from './environments/route'
import * as projectsRoute from './projects/route'
import * as retrieveRoute from './projects/[id]/retrieve/route'
import * as retrieveChangesRoute from './projects/[id]/retrieve/changes/route'
import * as jobRoute from './projects/[id]/retrieve/[jobId]/route'

const BASE = 'http://127.0.0.1:3000'
/** A session id shape that `redactText` removes. */
const SECRET = `00D${'A'.repeat(15)}!${'x'.repeat(48)}`

let dataDir: string
let projectDirs: string[]
let gateway: SampleOrgGateway
const previousEnv: Record<string, string | undefined> = {}

let dev: { id: string }
let projectId: string
let changeIds: string[]

function req(method: string, url: string, body?: unknown): Request {
  const headers: Record<string, string> = { host: '127.0.0.1:3000' }
  if (method !== 'GET') headers.origin = BASE
  if (body !== undefined) headers['content-type'] = 'application/json'
  return new Request(`${BASE}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
}

async function getJob(id: string, jobId: string): Promise<Response> {
  return jobRoute.GET(req('GET', `/api/projects/${id}/retrieve/${jobId}`), { params: Promise.resolve({ id, jobId }) })
}

async function registerProject(label: string): Promise<string> {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'opendeploy-rjob-root-')))
  projectDirs.push(root)
  await writeFile(
    path.join(root, 'sfdx-project.json'),
    JSON.stringify({ packageDirectories: [{ path: 'force-app', default: true }], sourceApiVersion: '62.0' }),
  )
  const registered = await projectsRoute.POST(req('POST', '/api/projects', { kind: 'register', root, label }))
  expect(registered.status).toBe(201)
  return (await registered.json()).project.id
}

async function startRetrieve(): Promise<RetrieveJobView> {
  const started = await retrieveRoute.POST(
    req('POST', `/api/projects/${projectId}/retrieve`, { sourceEnvId: dev.id, changeIds }),
    { params: Promise.resolve({ id: projectId }) },
  )
  expect(started.status).toBe(202)
  return (await started.json()).job
}

/** Polls the job route until the job leaves `running`. */
async function waitForFinished(jobId: string): Promise<RetrieveJobView> {
  for (let i = 0; i < 400; i++) {
    const response = await getJob(projectId, jobId)
    expect(response.status).toBe(200)
    const { job } = (await response.json()) as { job: RetrieveJobView }
    if (job.status !== 'running') return job
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(`Retrieve ${jobId} did not finish.`)
}

/** Puts a job straight into the process-wide job store that `getProjectRetrieveService` reads. */
function seedJob(job: ProjectRetrieveJob): void {
  const holder = globalThis as { [key: symbol]: Map<string, ProjectRetrieveJob> | undefined }
  const key = Symbol.for('opendeploy.projectRetrieveJobs')
  holder[key] ??= new Map()
  holder[key].set(job.id, job)
}

beforeEach(async () => {
  for (const key of ['OPENDEPLOY_ORG_SOURCE', 'OPENDEPLOY_DATA_DIR']) previousEnv[key] = process.env[key]
  dataDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'opendeploy-rjob-data-')))
  projectDirs = []
  process.env.OPENDEPLOY_ORG_SOURCE = 'sample'
  process.env.OPENDEPLOY_DATA_DIR = dataDir
  resetConfigForTests()
  resetOrgRegistryForTests()
  setOrgDetailServiceForTests()
  clearRetrieveJobsForTests()
  setStorageForTests(new MemoryStorage())
  gateway = new SampleOrgGateway()
  setOrgGatewayForTests(gateway)

  const saved = await environmentsRoute.POST(req('POST', '/api/environments', { username: 'sample-dev@opendeploy.sample', label: 'Dev' }))
  expect(saved.status).toBe(201)
  dev = (await saved.json()).environment
  projectId = await registerProject('Alpha')

  const listed = await retrieveChangesRoute.GET(
    req('GET', `/api/projects/${projectId}/retrieve/changes?sourceEnvId=${dev.id}&refresh=1`),
    { params: Promise.resolve({ id: projectId }) },
  )
  expect(listed.status).toBe(200)
  changeIds = ((await listed.json()).changes as { id: string; kind: string; type: string }[])
    .filter((c) => c.kind !== 'deleted' && (c.type === 'ApexClass' || c.type === 'Flow'))
    .slice(0, 2)
    .map((c) => c.id)
  expect(changeIds).toHaveLength(2)
})

afterEach(async () => {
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
  for (const dir of projectDirs) await rm(dir, { recursive: true, force: true })
})

describe('GET /api/projects/[id]/retrieve/[jobId]', () => {
  it('returns a running job, then the succeeded job with counts (R1.1)', async () => {
    const inner = gateway.retrieveToProject.bind(gateway)
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    gateway.retrieveToProject = async (input) => {
      await gate
      return inner(input)
    }

    const started = await startRetrieve()
    const running = await getJob(projectId, started.id)
    expect(running.status).toBe(200)
    expect((await running.json()).job).toMatchObject({
      id: started.id,
      status: 'running',
      finishedAt: null,
      sourceEnvId: dev.id,
      sourceLabel: 'Dev',
      selection: { kind: 'changes', changeIds },
      selectedCount: 2,
      componentCount: 0,
      fileCount: 0,
      message: null,
    })

    release()
    const finished = await waitForFinished(started.id)
    expect(finished).toMatchObject({ status: 'succeeded', selectedCount: 2, componentCount: 2, message: null, filesUnchanged: true })
    expect(finished.finishedAt).not.toBeNull()
    expect(finished.fileCount).toBeGreaterThanOrEqual(2)
    expect(finished).not.toHaveProperty('files')
    expect(finished).not.toHaveProperty('error')
    expect(finished).not.toHaveProperty('componentIds')
  })

  it('returns a failed job with the redacted message and filesUnchanged (R1.1)', async () => {
    gateway.retrieveToProject = async () => {
      throw new Error(`Retrieve failed for session ${SECRET}`)
    }

    const started = await startRetrieve()
    const failed = await waitForFinished(started.id)
    expect(failed).toMatchObject({ status: 'failed', componentCount: 0, fileCount: 0, filesUnchanged: true })
    expect(failed.message).toContain('Retrieve failed for session')
    expect(failed.message).toContain('[redacted]')
    expect(failed.message).not.toContain(SECRET)
    expect(failed).not.toHaveProperty('error')
  })

  it('reports filesUnchanged false for a failed job whose files were not all restored (R1.1)', async () => {
    seedJob({
      id: 'job-unrestored',
      mode: 'sample',
      projectId,
      projectLabel: 'Alpha',
      sourceEnvId: dev.id,
      sourceLabel: 'Dev',
      selection: { kind: 'changes', changeIds },
      status: 'failed',
      startedAt: '2026-01-01T00:00:00.000Z',
      finishedAt: '2026-01-01T00:00:05.000Z',
      componentIds: [],
      files: [],
      message: 'Retrieve failed.\nSome project files could not be restored.',
      error: { kind: 'command_failed', name: 'project retrieve start', message: 'Retrieve failed.' },
      filesUnchanged: false,
    } as ProjectRetrieveJob)

    const response = await getJob(projectId, 'job-unrestored')
    expect(response.status).toBe(200)
    const { job } = await response.json()
    expect(job).toMatchObject({ status: 'failed', filesUnchanged: false, message: 'Retrieve failed.\nSome project files could not be restored.' })
    expect(job).not.toHaveProperty('error')
  })

  it('answers 404 job_not_found for an unknown job id (R1.2)', async () => {
    const response = await getJob(projectId, 'no-such-job')
    expect(response.status).toBe(404)
    expect(JSON.stringify(await response.json())).toContain('job_not_found')
  })

  it("answers 404 for another project's job (R1.2)", async () => {
    const otherId = await registerProject('Beta')
    const started = await startRetrieve()
    await waitForFinished(started.id)

    const response = await getJob(otherId, started.id)
    expect(response.status).toBe(404)
    expect(JSON.stringify(await response.json())).toContain('job_not_found')
  })

  it("answers 404 for the other mode's job (R1.2)", async () => {
    const started = await startRetrieve()
    await waitForFinished(started.id)

    process.env.OPENDEPLOY_ORG_SOURCE = 'cli'
    resetConfigForTests()
    const response = await getJob(projectId, started.id)
    expect(response.status).toBe(404)
    expect(JSON.stringify(await response.json())).toContain('job_not_found')
  })
})
