/**
 * Basic checks of the scratch org, clean, push, pull, and test routes
 * (org-lifecycle R5.1, R6.10, R7.2 to R7.4, R7.8, R8.2, R8.4, R8.7, R9.4) in
 * sample mode on MemoryStorage. Full route tests are task 11.4.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import * as cleanRoute from '@/app/api/orgs/scratch/clean/route'
import * as definitionsRoute from '@/app/api/orgs/scratch/definitions/route'
import * as pullRoute from '@/app/api/orgs/scratch/pull/route'
import * as pushRoute from '@/app/api/orgs/scratch/push/route'
import * as scratchRoute from '@/app/api/orgs/scratch/route'
import * as testsRoute from '@/app/api/orgs/tests/route'
import { resetConfigForTests } from '@/lib/config'
import { resetOrgRegistryForTests } from '@/lib/environments/registry'
import { resetOrgLifecycleGatewayForTests } from '@/lib/orgs'
import { resetOrgLifecycleServiceForTests } from '@/lib/orgs/service'
import { setOrgGatewayForTests } from '@/lib/salesforce'
import { putSimulatedOrg, resetSimulatedOrgsForTests, SAMPLE_DEV_HUB_USERNAME } from '@/lib/salesforce/sample-orgs'
import { resetStorageForTests, setStorageForTests } from '@/lib/storage'
import { MemoryStorage } from '@/lib/storage/memory'

const BASE = 'http://127.0.0.1:3000/api/orgs'
const SCRATCH = 'feature-one@opendeploy-scratch.sample'

function req(pathname: string, method = 'POST', body?: unknown): Request {
  return new Request(`${BASE}${pathname}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

async function json(response: Response) {
  return { status: response.status, body: await response.json() }
}

let storage: MemoryStorage
let dataDir: string
const previousEnv: Record<string, string | undefined> = {}

function resetAll() {
  resetOrgLifecycleServiceForTests()
  resetOrgLifecycleGatewayForTests()
  setOrgGatewayForTests(null)
  resetOrgRegistryForTests()
  resetSimulatedOrgsForTests()
}

beforeEach(async () => {
  for (const key of ['OPENDEPLOY_ORG_SOURCE', 'OPENDEPLOY_DATA_DIR']) previousEnv[key] = process.env[key]
  dataDir = await mkdtemp(path.join(tmpdir(), 'od-scratch-routes-'))
  process.env.OPENDEPLOY_ORG_SOURCE = 'sample'
  process.env.OPENDEPLOY_DATA_DIR = dataDir
  resetConfigForTests()
  storage = new MemoryStorage()
  setStorageForTests(storage)
  resetAll()
})

afterEach(async () => {
  resetAll()
  resetStorageForTests()
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  resetConfigForTests()
  await rm(dataDir, { recursive: true, force: true })
})

function scratchOrg() {
  putSimulatedOrg({
    username: SCRATCH,
    alias: 'feature',
    orgId: '00D0000000SCRATCHA',
    instanceUrl: null,
    isSandbox: false,
    isScratch: true,
    connectedStatus: 'Connected',
    isDevHub: false,
    isExpired: false,
    expirationDate: '2099-01-01',
  })
}

async function project() {
  const root = path.join(dataDir, 'proj')
  await mkdir(path.join(root, 'force-app'), { recursive: true })
  await writeFile(path.join(root, 'sfdx-project.json'), JSON.stringify({ packageDirectories: [{ path: 'force-app', default: true }] }))
  return storage.projects.create({ mode: 'sample', label: 'proj', root, defaultPackageDir: 'force-app' })
}

describe('/api/orgs/scratch', () => {
  it('refuses to list or create without a Dev Hub', async () => {
    const list = await json(await scratchRoute.GET(req('/scratch', 'GET')))
    expect(list.status).toBe(409)
    expect(list.body.code).toBe('devhub_missing')
    const create = await json(await scratchRoute.POST(req('/scratch', 'POST', { alias: 'feature' })))
    expect(create.status).toBe(409)
    expect(create.body.code).toBe('devhub_missing')
  })

  it('lists, creates, deletes, and cleans with a designated Dev Hub', async () => {
    await storage.devHubs.set('sample', SAMPLE_DEV_HUB_USERNAME)

    const list = await json(await scratchRoute.GET(req('/scratch', 'GET')))
    expect(list.status).toBe(200)
    expect(list.body.devHub).toBe(SAMPLE_DEV_HUB_USERNAME)
    expect(Array.isArray(list.body.scratchOrgs)).toBe(true)

    const badAlias = await json(await scratchRoute.POST(req('/scratch', 'POST', { alias: '-bad' })))
    expect(badAlias.status).toBe(400)
    expect(badAlias.body.code).toBe('invalid_alias')

    const created = await json(await scratchRoute.POST(req('/scratch', 'POST', { alias: 'feature', durationDays: 3 })))
    expect(created.status).toBe(202)
    expect(created.body).toMatchObject({ kind: 'scratch_create', status: 'running' })

    const deleted = await json(await scratchRoute.DELETE(req('/scratch', 'DELETE', { targets: ['nobody@example.com'] })))
    expect(deleted.status).toBe(200)
    expect(deleted.body.outcomes).toHaveLength(1)
    expect(deleted.body.outcomes[0]).toMatchObject({ target: 'nobody@example.com', ok: false })
    expect(deleted.body.outcomes[0].error.cliError).toBeUndefined()

    const cleaned = await json(await cleanRoute.POST())
    expect(cleaned.status).toBe(200)
    expect(Array.isArray(cleaned.body.removed)).toBe(true)
  })

  it('rejects a delete without targets', async () => {
    const response = await scratchRoute.DELETE(req('/scratch', 'DELETE', { targets: [] }))
    expect(response.status).toBe(400)
  })
})

describe('/api/orgs/scratch/push and /pull', () => {
  it('returns 404 for an unknown project and 400 for a non-scratch org', async () => {
    const unknown = await json(await pushRoute.POST(req('/scratch/push', 'POST', { projectId: 'nope', org: SCRATCH })))
    expect(unknown.status).toBe(404)
    expect(unknown.body.code).toBe('unknown_project')

    const { id } = await project()
    const notScratch = await json(await pullRoute.POST(req('/scratch/pull', 'POST', { projectId: id, org: 'sample-dev' })))
    expect(notScratch.status).toBe(400)
    expect(notScratch.body.code).toBe('not_scratch_org')
  })

  it('starts a push and a pull that ignores conflicts with 202', async () => {
    scratchOrg()
    const { id } = await project()
    const push = await json(await pushRoute.POST(req('/scratch/push', 'POST', { projectId: id, org: 'feature' })))
    expect(push.status).toBe(202)
    expect(push.body).toMatchObject({ kind: 'push', status: 'running' })

    // Wait for the push to release the Project_Lock before the pull.
    for (let i = 0; i < 100; i++) {
      const op = await storage.orgOperations.get(push.body.id)
      if (op && op.status !== 'running') break
      await new Promise((resolve) => setTimeout(resolve, 10))
    }

    const pull = await json(
      await pullRoute.POST(req('/scratch/pull', 'POST', { projectId: id, org: 'feature', ignoreConflicts: true })),
    )
    expect(pull.status).toBe(202)
    expect(pull.body).toMatchObject({ kind: 'pull', params: { ignoreConflicts: true } })
  })

  it('rejects a body without a project', async () => {
    const response = await pushRoute.POST(req('/scratch/push', 'POST', { org: SCRATCH }))
    expect(response.status).toBe(400)
  })
})

describe('/api/orgs/tests', () => {
  it('starts a Test_Run in a sandbox and refuses a production org', async () => {
    const started = await json(await testsRoute.POST(req('/tests', 'POST', { org: 'sample-qa', level: 'RunLocalTests' })))
    expect(started.status).toBe(202)
    expect(started.body.kind).toBe('test_run')

    const prod = await json(await testsRoute.POST(req('/tests', 'POST', { org: 'sample-prod', level: 'RunLocalTests' })))
    expect(prod.status).toBe(400)
    expect(prod.body.code).toBe('not_test_org')
  })

  it('rejects an invalid class name', async () => {
    const bad = await json(await testsRoute.POST(req('/tests', 'POST', { org: 'sample-qa', classNames: ['1 bad'] })))
    expect(bad.status).toBe(400)
    expect(bad.body.code).toBe('invalid_class_name')
  })
})

describe('/api/orgs/scratch/definitions', () => {
  const get = (query: string) => definitionsRoute.GET(new Request(`${BASE}/scratch/definitions${query}`))

  it('returns config/project-scratch-def.json only when the project has it (R6.3)', async () => {
    const created = await project()
    const missing = await json(await get(`?projectId=${created.id}`))
    expect(missing).toEqual({ status: 200, body: { projectId: created.id, path: null } })

    await mkdir(path.join(created.root, 'config'), { recursive: true })
    await writeFile(path.join(created.root, 'config', 'project-scratch-def.json'), '{"edition":"Developer"}')
    const found = await json(await get(`?projectId=${created.id}`))
    expect(found.body.path).toBe('config/project-scratch-def.json')
  })

  it('returns 404 for an unknown project', async () => {
    expect((await get('?projectId=nope')).status).toBe(404)
    expect((await get('')).status).toBe(404)
  })
})
