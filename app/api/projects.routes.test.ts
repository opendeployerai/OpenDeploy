import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { setOrgDetailServiceForTests } from '@/lib/org-details/service'
import { resetConfigForTests } from '@/lib/config'
import { resetOrgRegistryForTests } from '@/lib/environments/registry'
import { clearRetrieveJobsForTests, getProjectRetrieveService } from '@/lib/projects/retrieve'
import { resetOrgGatewayForTests, setOrgGatewayForTests } from '@/lib/salesforce'
import { SampleOrgGateway } from '@/lib/salesforce/sample-gateway'
import { resetStorageForTests, setStorageForTests } from '@/lib/storage'
import { MemoryStorage } from '@/lib/storage/memory'

import * as environmentsRoute from './environments/route'
import * as projectsRoute from './projects/route'
import * as projectRoute from './projects/[id]/route'
import * as changesRoute from './projects/[id]/changes/route'
import * as retrieveRoute from './projects/[id]/retrieve/route'
import * as retrieveChangesRoute from './projects/[id]/retrieve/changes/route'

const BASE = 'http://127.0.0.1:3000'
const DEV = 'sample-dev@opendeploy.sample'

let dataDir: string
let parent: string
let previous: Record<string, string | undefined>

function ctx(id: string) {
  return { params: Promise.resolve({ id }) }
}

function json(method: string, url: string, body: unknown): Request {
  return new Request(`${BASE}${url}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

async function makeDxFolder(name: string): Promise<string> {
  const dir = path.join(parent, name)
  await mkdir(path.join(dir, 'force-app', 'main', 'default', 'classes'), { recursive: true })
  await writeFile(path.join(dir, 'sfdx-project.json'), JSON.stringify({ packageDirectories: [{ path: 'force-app', default: true }] }))
  await writeFile(path.join(dir, 'force-app', 'main', 'default', 'classes', 'A.cls'), 'class A {}')
  return dir
}

async function register(root: string, label: string) {
  const response = await projectsRoute.POST(json('POST', '/api/projects', { kind: 'register', root, label }))
  return { response, body: await response.json() }
}

async function saveDev(): Promise<string> {
  const response = await environmentsRoute.POST(json('POST', '/api/environments', { username: DEV, label: 'Dev' }))
  return (await response.json()).environment.id
}

beforeEach(async () => {
  previous = { src: process.env.OPENDEPLOY_ORG_SOURCE, data: process.env.OPENDEPLOY_DATA_DIR }
  dataDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'od-routes-data-')))
  parent = await realpath(await mkdtemp(path.join(os.tmpdir(), 'od-routes-proj-')))
  process.env.OPENDEPLOY_ORG_SOURCE = 'sample'
  process.env.OPENDEPLOY_DATA_DIR = dataDir
  resetConfigForTests()
  resetOrgRegistryForTests()
  setOrgDetailServiceForTests()
  clearRetrieveJobsForTests()
  setStorageForTests(new MemoryStorage())
  setOrgGatewayForTests(new SampleOrgGateway())
})

afterEach(async () => {
  resetOrgGatewayForTests()
  resetStorageForTests()
  resetOrgRegistryForTests()
  setOrgDetailServiceForTests()
  clearRetrieveJobsForTests()
  for (const [key, value] of [
    ['OPENDEPLOY_ORG_SOURCE', previous.src],
    ['OPENDEPLOY_DATA_DIR', previous.data],
  ] as const) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  resetConfigForTests()
  await rm(parent, { recursive: true, force: true })
  await rm(dataDir, { recursive: true, force: true })
})

describe('project registration routes', () => {
  it('registers an existing DX folder and lists it with availability (R1.2, R1.6)', async () => {
    const root = await makeDxFolder('one')
    const { response, body } = await register(root, 'One')
    expect(response.status).toBe(201)
    expect(body.project).toMatchObject({ label: 'One', defaultPackageDir: 'force-app', versionControl: false, availability: { available: true } })

    const list = await (await projectsRoute.GET()).json()
    expect(list.projects).toHaveLength(1)
    expect(list.projects[0].id).toBe(body.project.id)
  })

  it('rejects bad bodies with 400 and names the broken label rule (R1.4)', async () => {
    expect((await projectsRoute.POST(json('POST', '/api/projects', 'not json'))).status).toBe(400)
    expect((await projectsRoute.POST(json('POST', '/api/projects', { kind: 'other' }))).status).toBe(400)

    const root = await makeDxFolder('two')
    const empty = await register(root, '   ')
    expect(empty.response.status).toBe(400)
    expect(empty.body).toMatchObject({ code: 'invalid_label', rule: 'empty' })
  })

  it('rejects a folder that is not a DX project with 400 (R1.3)', async () => {
    const plain = path.join(parent, 'plain')
    await mkdir(plain)
    const { response, body } = await register(plain, 'Plain')
    expect(response.status).toBe(400)
    expect(body.code).toBe('not_a_project')
  })

  it('answers 409 for a root that is already registered', async () => {
    const root = await makeDxFolder('dup')
    expect((await register(root, 'A')).response.status).toBe(201)
    const again = await register(root, 'B')
    expect(again.response.status).toBe(409)
    expect(again.body.code).toBe('root_taken')
  })

  it('answers 409 when create targets a non-empty folder (R1.5)', async () => {
    const target = path.join(parent, 'Full')
    await mkdir(target)
    await writeFile(path.join(target, 'x.txt'), 'x')
    const response = await projectsRoute.POST(json('POST', '/api/projects', { kind: 'create', parentDir: parent, label: 'Full' }))
    expect(response.status).toBe(409)
    expect((await response.json()).code).toBe('folder_not_empty')
  })
})

describe('project detail and removal routes', () => {
  it('returns detail, 404 for unknown ids, and removes only the registration (R1.6, R1.8)', async () => {
    const root = await makeDxFolder('detail')
    const { body } = await register(root, 'Detail')
    const id = body.project.id as string

    const detail = await (await projectRoute.GET(new Request(`${BASE}/api/projects/${id}`), ctx(id))).json()
    expect(detail.packageDirectories).toEqual([{ path: 'force-app', default: true }])
    expect(detail.lastRetrieve).toBeNull()

    expect((await projectRoute.GET(new Request(`${BASE}/api/projects/nope`), ctx('nope'))).status).toBe(404)
    expect((await projectRoute.DELETE(new Request(`${BASE}/api/projects/nope`), ctx('nope'))).status).toBe(404)

    const removed = await projectRoute.DELETE(new Request(`${BASE}/api/projects/${id}`), ctx(id))
    expect(removed.status).toBe(200)
    expect(await readFile(path.join(root, 'sfdx-project.json'), 'utf8')).toContain('force-app')
    expect((await (await projectsRoute.GET()).json()).projects).toEqual([])
  })

  it('reports an unavailable project in detail and blocks changes with 409 (R1.7)', async () => {
    const root = await makeDxFolder('gone')
    const id = (await register(root, 'Gone')).body.project.id as string
    await rm(root, { recursive: true, force: true })

    const detail = await (await projectRoute.GET(new Request(`${BASE}/api/projects/${id}`), ctx(id))).json()
    expect(detail.project.availability).toEqual({ available: false, reason: 'missing_root' })

    const changes = await changesRoute.GET(new Request(`${BASE}/api/projects/${id}/changes`), ctx(id))
    expect(changes.status).toBe(409)
    expect((await changes.json()).code).toBe('project_unavailable')
  })
})

describe('project changes and retrieve routes', () => {
  it('returns no_baseline with 200 before any retrieve, 404 for unknown ids (R4.3)', async () => {
    const root = await makeDxFolder('base')
    const id = (await register(root, 'Base')).body.project.id as string
    const response = await changesRoute.GET(new Request(`${BASE}/api/projects/${id}/changes?refresh=1`), ctx(id))
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ status: 'no_baseline', offerRetrieve: true })
    expect((await changesRoute.GET(new Request(`${BASE}/api/projects/x/changes`), ctx('x'))).status).toBe(404)
  })

  it('validates the retrieve body and maps refusals (R3.1, R3.6)', async () => {
    const root = await makeDxFolder('ret')
    const id = (await register(root, 'Ret')).body.project.id as string
    const post = (body: unknown, target = id) => retrieveRoute.POST(json('POST', `/api/projects/${target}/retrieve`, body), ctx(target))

    expect((await post({})).status).toBe(400)
    expect((await post({ sourceEnvId: 'e', changeIds: ['ApexClass:A'], metadataTypes: ['ApexClass'] })).status).toBe(400)
    expect((await post({ sourceEnvId: 'missing', metadataTypes: ['ApexClass'] })).status).toBe(404)
    expect((await post({ sourceEnvId: 'e', metadataTypes: ['ApexClass'] }, 'nope')).status).toBe(404)

    const envId = await saveDev()
    const bad = await post({ sourceEnvId: envId, metadataTypes: ['NotAType'] })
    expect(bad.status).toBe(400)
    expect((await bad.json()).code).toBe('invalid_selection')
  })

  it('lists source Changes, starts a retrieve with 202, then shows Local_Changes (R3.1, R3.4, R4.1)', async () => {
    const root = await makeDxFolder('flow')
    const id = (await register(root, 'Flow')).body.project.id as string
    const envId = await saveDev()

    expect((await retrieveChangesRoute.GET(new Request(`${BASE}/api/projects/${id}/retrieve/changes`), ctx(id))).status).toBe(400)
    const listed = await retrieveChangesRoute.GET(
      new Request(`${BASE}/api/projects/${id}/retrieve/changes?sourceEnvId=${envId}&refresh=1`),
      ctx(id),
    )
    expect(listed.status).toBe(200)
    expect((await listed.json()).changes.length).toBeGreaterThan(0)

    const started = await retrieveRoute.POST(
      json('POST', `/api/projects/${id}/retrieve`, { sourceEnvId: envId, metadataTypes: ['ApexClass'] }),
      ctx(id),
    )
    expect(started.status).toBe(202)
    const { job } = await started.json()
    expect(job).toMatchObject({ projectId: id, status: 'running' })

    // The job runs in the background; wait for it to finish.
    const service = getProjectRetrieveService()
    for (let i = 0; i < 200 && service.getJob(job.id)?.status === 'running'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    expect(service.getJob(job.id)?.status).toBe('succeeded')

    const changes = await (await changesRoute.GET(new Request(`${BASE}/api/projects/${id}/changes`), ctx(id))).json()
    expect(changes.status).toBe('ok')
    expect(changes.baseline.kind).toBe('retrieve_snapshot')
    expect(changes.changes).toEqual([])

    const detail = await (await projectRoute.GET(new Request(`${BASE}/api/projects/${id}`), ctx(id))).json()
    expect(detail.lastRetrieve).toMatchObject({ sourceLabel: 'Dev' })
  })
})
