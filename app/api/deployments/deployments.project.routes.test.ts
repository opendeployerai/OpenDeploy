/**
 * Route tests for deployments whose source is a Local_Project (R5.1, R5.4, R6.1, R6.2, R6.5, R12.5):
 * create with a `source`, selection, compare, validate/start refusals, and the current selection
 * hash that keeps the review screen from reporting a fresh project validation as stale.
 */
import { mkdtemp, realpath, rm, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { setOrgDetailServiceForTests } from '@/lib/org-details/service'
import { resetConfigForTests } from '@/lib/config'
import { productionBlocker } from '@/lib/deployments/review-view'
import { resetOrgRegistryForTests } from '@/lib/environments/registry'
import { resetOrgGatewayForTests, setOrgGatewayForTests } from '@/lib/salesforce'
import { SampleOrgGateway } from '@/lib/salesforce/sample-gateway'
import { resetStorageForTests, setStorageForTests } from '@/lib/storage'
import { MemoryStorage } from '@/lib/storage/memory'

import * as environmentsRoute from '../environments/route'
import * as changesRoute from '../environments/[id]/changes/route'
import * as projectsRoute from '../projects/route'
import * as deploymentsRoute from './route'
import * as deploymentRoute from './[id]/route'
import * as selectionRoute from './[id]/selection/route'
import * as queueRoute from './[id]/queue/route'
import * as validateRoute from './[id]/validate/route'
import * as startRoute from './[id]/start/route'
import * as diffRoute from './[id]/diff/route'

const BASE = 'http://127.0.0.1:3000'

let storage: MemoryStorage
let dataDir: string
let projectDir: string
const previousEnv: Record<string, string | undefined> = {}

let dev: { id: string }
let qa: { id: string }
let prod: { id: string }
let projectId: string
let changeIds: string[]

function ctx(id: string) {
  return { params: Promise.resolve({ id }) }
}

function json(method: string, url: string, body?: unknown): Request {
  return new Request(`${BASE}${url}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

async function saveEnv(alias: string, label: string): Promise<{ id: string }> {
  const response = await environmentsRoute.POST(json('POST', '/api/environments', { username: `${alias}@opendeploy.sample`, label }))
  expect(response.status).toBe(201)
  return (await response.json()).environment
}

/** The file of an Apex class or Flow id inside the project. */
function fileOf(changeId: string): string {
  const [type, name] = changeId.split(':')
  const [folder, ext] = type === 'ApexClass' ? ['classes', 'cls'] : ['flows', 'flow-meta.xml']
  return path.join(projectDir, 'force-app', 'main', 'default', folder, `${name}.${ext}`)
}

async function createFromProject(target: { id: string }, name = 'From project') {
  const response = await deploymentsRoute.POST(json('POST', '/api/deployments', { name, targetEnvId: target.id, source: { kind: 'project', projectId } }))
  expect(response.status).toBe(201)
  return (await response.json()).deployment as { id: string }
}

async function queuedFromProject(target: { id: string }, name?: string) {
  const { id } = await createFromProject(target, name)
  const selected = await selectionRoute.PUT(json('PUT', `/api/deployments/${id}/selection`, { changeIds }), ctx(id))
  expect(selected.status).toBe(200)
  expect((await queueRoute.POST(json('POST', `/api/deployments/${id}/queue`), ctx(id))).status).toBe(200)
  return id
}

beforeEach(async () => {
  for (const key of ['OPENDEPLOY_ORG_SOURCE', 'OPENDEPLOY_DATA_DIR']) previousEnv[key] = process.env[key]
  dataDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'opendeploy-proj-routes-')))
  projectDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'opendeploy-proj-root-')))
  process.env.OPENDEPLOY_ORG_SOURCE = 'sample'
  process.env.OPENDEPLOY_DATA_DIR = dataDir
  resetConfigForTests()
  resetOrgRegistryForTests()
  setOrgDetailServiceForTests()
  storage = new MemoryStorage()
  setStorageForTests(storage)
  setOrgGatewayForTests(new SampleOrgGateway())
  dev = await saveEnv('sample-dev', 'Dev')
  qa = await saveEnv('sample-qa', 'QA')
  prod = await saveEnv('sample-prod', 'Production')

  const listing = await (await changesRoute.GET(new Request(`${BASE}/api/environments/${dev.id}/changes`), ctx(dev.id))).json()
  changeIds = (listing.changes as { id: string; kind: string; type: string }[])
    .filter((change) => change.kind !== 'deleted' && (change.type === 'ApexClass' || change.type === 'Flow'))
    .slice(0, 2)
    .map((change) => change.id)
  expect(changeIds).toHaveLength(2)

  await writeFile(
    path.join(projectDir, 'sfdx-project.json'),
    JSON.stringify({ packageDirectories: [{ path: 'force-app', default: true }], sourceApiVersion: '62.0' }),
  )
  await new SampleOrgGateway().retrieve('sample-dev', changeIds, path.join(projectDir, 'force-app'))
  const registered = await projectsRoute.POST(json('POST', '/api/projects', { kind: 'register', root: projectDir, label: 'Alpha' }))
  expect(registered.status).toBe(201)
  projectId = (await registered.json()).project.id
})

afterEach(async () => {
  resetOrgGatewayForTests()
  resetStorageForTests()
  resetOrgRegistryForTests()
  setOrgDetailServiceForTests()
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  resetConfigForTests()
  await rm(dataDir, { recursive: true, force: true })
  await rm(projectDir, { recursive: true, force: true })
})

describe('POST /api/deployments with a source', () => {
  it('creates a project-source draft that snapshots the project label and lists its source (R6.1, R12.5)', async () => {
    const response = await deploymentsRoute.POST(json('POST', '/api/deployments', { name: 'P1', targetEnvId: qa.id, source: { kind: 'project', projectId } }))
    expect(response.status).toBe(201)
    const { deployment } = await response.json()
    expect(deployment).toMatchObject({
      status: 'draft',
      source: { kind: 'project', projectId, projectLabel: 'Alpha' },
      sourceLabel: 'Alpha',
      targetLabel: 'QA',
    })

    const list = await (await deploymentsRoute.GET()).json()
    expect(list.deployments.map((d: { source: { kind: string } }) => d.source.kind)).toEqual(['project'])
  })

  it('still accepts the org shapes and records an org source', async () => {
    const plain = await deploymentsRoute.POST(json('POST', '/api/deployments', { name: 'A', sourceEnvId: dev.id, targetEnvId: qa.id }))
    expect((await plain.json()).deployment.source).toEqual({ kind: 'org' })
    const union = await deploymentsRoute.POST(
      json('POST', '/api/deployments', { name: 'B', targetEnvId: qa.id, source: { kind: 'org', sourceEnvId: dev.id } }),
    )
    expect(union.status).toBe(201)
    expect((await union.json()).deployment.source).toEqual({ kind: 'org' })
  })

  it('rejects incomplete sources with 400 and a promotion source with source_not_supported', async () => {
    const noSource = await deploymentsRoute.POST(json('POST', '/api/deployments', { name: 'X', targetEnvId: qa.id }))
    expect(noSource.status).toBe(400)
    expect((await noSource.json()).code).toBe('invalid_body')

    const noProject = await deploymentsRoute.POST(json('POST', '/api/deployments', { name: 'X', targetEnvId: qa.id, source: { kind: 'project' } }))
    expect(noProject.status).toBe(400)
    expect((await noProject.json()).code).toBe('invalid_body')

    const unknownKind = await deploymentsRoute.POST(json('POST', '/api/deployments', { name: 'X', targetEnvId: qa.id, source: { kind: 'git' } }))
    expect(unknownKind.status).toBe(400)

    const promotion = await deploymentsRoute.POST(
      json('POST', '/api/deployments', { name: 'X', targetEnvId: qa.id, source: { kind: 'promotion', projectId } }),
    )
    expect(promotion.status).toBe(400)
    expect((await promotion.json()).code).toBe('source_not_supported')
  })

  it('answers 409 project_unavailable for an unknown project or a missing root (R1.7)', async () => {
    const unknown = await deploymentsRoute.POST(json('POST', '/api/deployments', { name: 'X', targetEnvId: qa.id, source: { kind: 'project', projectId: 'nope' } }))
    expect(unknown.status).toBe(409)
    expect((await unknown.json()).code).toBe('project_unavailable')

    await rm(projectDir, { recursive: true, force: true })
    const missing = await deploymentsRoute.POST(json('POST', '/api/deployments', { name: 'X', targetEnvId: qa.id, source: { kind: 'project', projectId } }))
    expect(missing.status).toBe(409)
    expect(await missing.json()).toMatchObject({ code: 'project_unavailable', cause: 'missing_root' })
  })
})

describe('project-source selection, compare, and run', () => {
  it('selects, queues, and compares the project files against the target (R5.1)', async () => {
    const id = await queuedFromProject(qa)
    const response = await diffRoute.GET(new Request(`${BASE}/api/deployments/${id}/diff`), ctx(id))
    expect(response.status).toBe(200)
    const { comparisons } = await response.json()
    expect(comparisons.map((c: { changeId: string }) => c.changeId)).toEqual(changeIds)
    for (const comparison of comparisons) expect(['new', 'modified', 'unchanged']).toContain(comparison.status)
  })

  it('marks a Change whose files are gone "could-not-compare" and compares the rest (R5.4)', async () => {
    const id = await queuedFromProject(qa)
    await unlink(fileOf(changeIds[0]))
    const { comparisons } = await (await diffRoute.GET(new Request(`${BASE}/api/deployments/${id}/diff`), ctx(id))).json()
    expect(comparisons[0].status).toBe('could-not-compare')
    expect(['new', 'modified', 'unchanged']).toContain(comparisons[1].status)
  })

  it('answers 409 from compare when the project folder is gone (R1.7)', async () => {
    const id = await queuedFromProject(qa)
    await rm(projectDir, { recursive: true, force: true })
    const response = await diffRoute.GET(new Request(`${BASE}/api/deployments/${id}/diff`), ctx(id))
    expect(response.status).toBe(409)
    expect((await response.json()).code).toBe('project_unavailable')
  })

  it('answers 409 with the missing ids from validate and start when a selected file is gone (R6.5)', async () => {
    const id = await queuedFromProject(qa)
    await unlink(fileOf(changeIds[0]))

    const validate = await validateRoute.POST(json('POST', `/api/deployments/${id}/validate`), ctx(id))
    expect(validate.status).toBe(409)
    expect(await validate.json()).toMatchObject({ code: expect.stringMatching(/missing_changes|checks_failed|retrieve_failed/) })

    const start = await startRoute.POST(json('POST', `/api/deployments/${id}/start`), ctx(id))
    expect(start.status).toBe(409)
    expect(await start.json()).toMatchObject({ code: 'missing_changes', ids: [changeIds[0]] })
    expect((await storage.deployments.get(id))?.status).toBe('queued')
  })

  it('starts a sandbox deployment from the project (R6.2)', async () => {
    const id = await queuedFromProject(qa)
    const started = await startRoute.POST(json('POST', `/api/deployments/${id}/start`), ctx(id))
    expect(started.status).toBe(202)
    expect((await started.json()).deployment).toMatchObject({ status: 'running', source: { kind: 'project' } })
  })
})

describe('GET /api/deployments/[id] current selection hash (R6.4)', () => {
  async function validatedProduction() {
    const id = await queuedFromProject(prod, 'To prod')
    const validate = await validateRoute.POST(json('POST', `/api/deployments/${id}/validate`), ctx(id))
    expect(validate.status).toBe(202)
    await storage.deployments.finishValidation(id, {
      status: 'succeeded',
      finishedAt: new Date().toISOString(),
      quickDeployEligible: false,
      errors: [],
      testFailures: [],
    })
    return id
  }

  async function read(id: string) {
    return (await (await deploymentRoute.GET(new Request(`${BASE}/api/deployments/${id}`), ctx(id))).json()).deployment
  }

  it('matches the validation hash until a selected file changes, then differs', async () => {
    const id = await validatedProduction()

    const fresh = await read(id)
    expect(fresh.currentSelectionHash).toBe(fresh.validation.selectionHash)
    expect(productionBlocker(fresh)).toBeNull()

    await writeFile(fileOf(changeIds[0]), 'public class Edited {}\n')
    const edited = await read(id)
    // The stored hash is from selection time and does not see the edit; the current hash does.
    expect(edited.selectionHash).toBe(edited.validation.selectionHash)
    expect(edited.currentSelectionHash).not.toBe(edited.validation.selectionHash)
    expect(productionBlocker(edited)?.code).toBe('validation_stale')
  })

  it('leaves currentSelectionHash off an org-source deployment', async () => {
    const created = await deploymentsRoute.POST(json('POST', '/api/deployments', { name: 'Org', sourceEnvId: dev.id, targetEnvId: qa.id }))
    const { id } = (await created.json()).deployment
    expect((await read(id)).currentSelectionHash).toBeUndefined()
  })
})
