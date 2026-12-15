/**
 * Basic checks of the sandbox and Org_Operation routes (org-lifecycle R10.1,
 * R10.5, R10.6, R11.2, R11.6, R11.9, R12.3) in sample mode on MemoryStorage.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import * as operationRoute from '@/app/api/orgs/operations/[id]/route'
import * as operationsRoute from '@/app/api/orgs/operations/route'
import * as refreshRoute from '@/app/api/orgs/sandboxes/[name]/refresh/route'
import * as sandboxRoute from '@/app/api/orgs/sandboxes/[name]/route'
import * as sandboxesRoute from '@/app/api/orgs/sandboxes/route'
import { resetConfigForTests } from '@/lib/config'
import { resetOrgRegistryForTests } from '@/lib/environments/registry'
import { resetOrgLifecycleGatewayForTests } from '@/lib/orgs'
import { resetOrgLifecycleServiceForTests } from '@/lib/orgs/service'
import { setOrgGatewayForTests } from '@/lib/salesforce'
import { resetSimulatedOrgsForTests } from '@/lib/salesforce/sample-orgs'
import { resetStorageForTests, setStorageForTests } from '@/lib/storage'
import { MemoryStorage } from '@/lib/storage/memory'

const BASE = 'http://127.0.0.1:3000/api/orgs'
const PROD = 'sample-prod'

function req(pathname: string, method = 'GET', body?: unknown): Request {
  return new Request(`${BASE}${pathname}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

async function json(response: Response) {
  return { status: response.status, body: await response.json() }
}

const named = (name: string) => ({ params: Promise.resolve({ name }) })
const withId = (id: string) => ({ params: Promise.resolve({ id }) })

let storage: MemoryStorage
let previousOrgSource: string | undefined

function resetAll() {
  resetOrgLifecycleServiceForTests()
  resetOrgLifecycleGatewayForTests()
  setOrgGatewayForTests(null)
  resetOrgRegistryForTests()
  resetSimulatedOrgsForTests()
}

beforeEach(() => {
  previousOrgSource = process.env.OPENDEPLOY_ORG_SOURCE
  process.env.OPENDEPLOY_ORG_SOURCE = 'sample'
  resetConfigForTests()
  storage = new MemoryStorage()
  setStorageForTests(storage)
  resetAll()
})

afterEach(() => {
  resetAll()
  resetStorageForTests()
  if (previousOrgSource === undefined) delete process.env.OPENDEPLOY_ORG_SOURCE
  else process.env.OPENDEPLOY_ORG_SOURCE = previousOrgSource
  resetConfigForTests()
})

describe('/api/orgs/sandboxes', () => {
  it('lists the sandboxes of a production org (R10.1)', async () => {
    const { status, body } = await json(await sandboxesRoute.GET(req(`/sandboxes?productionOrg=${PROD}`)))
    expect(status).toBe(200)
    expect(body.sandboxes.map((row: { name: string }) => row.name)).toContain('Dev')
  })

  it('requires a production org', async () => {
    expect((await sandboxesRoute.GET(req('/sandboxes'))).status).toBe(400)
    const { status, body } = await json(await sandboxesRoute.GET(req('/sandboxes?productionOrg=sample-qa')))
    expect([status, body.code]).toEqual([400, 'not_production_org'])
  })

  it('needs confirmed: true, then starts a sandbox_create operation (R10.5, R10.6)', async () => {
    const input = { productionOrg: PROD, name: 'Feat1', licenseType: 'DEVELOPER' }
    const refused = await json(await sandboxesRoute.POST(req('/sandboxes', 'POST', input)))
    expect([refused.status, refused.body.code]).toEqual([400, 'confirmation_required'])
    expect(await storage.orgOperations.list('sample')).toEqual([])

    const started = await json(await sandboxesRoute.POST(req('/sandboxes', 'POST', { ...input, confirmed: true })))
    expect(started.status).toBe(202)
    expect(started.body).toMatchObject({ kind: 'sandbox_create', status: 'running', actor: 'user' })
  })

  it('rejects a body that is not JSON', async () => {
    const response = await sandboxesRoute.POST(new Request(`${BASE}/sandboxes`, { method: 'POST', body: '{' }))
    expect((await json(response)).body.code).toBe('invalid_body')
  })
})

describe('/api/orgs/sandboxes/[name]', () => {
  it('refuses a refresh whose typed name does not match, starting nothing (R11.9)', async () => {
    const { status, body } = await json(
      await refreshRoute.POST(req('/sandboxes/Dev/refresh', 'POST', { productionOrg: PROD, typedName: 'dev' }), named('Dev')),
    )
    expect([status, body.code]).toEqual([400, 'confirmation_mismatch'])
    expect(await storage.orgOperations.list('sample')).toEqual([])
  })

  it('starts a refresh when the typed name matches (R11.2)', async () => {
    const { status, body } = await json(
      await refreshRoute.POST(req('/sandboxes/Dev/refresh', 'POST', { productionOrg: PROD, typedName: 'Dev' }), named('Dev')),
    )
    expect(status).toBe(202)
    expect(body).toMatchObject({ kind: 'sandbox_refresh', targetLabel: 'Dev' })
  })

  it('refuses a deletion whose typed name does not match (R11.9)', async () => {
    const { status, body } = await json(
      await sandboxRoute.DELETE(req('/sandboxes/QA', 'DELETE', { productionOrg: PROD, typedName: 'Q A' }), named('QA')),
    )
    expect([status, body.code]).toEqual([400, 'confirmation_mismatch'])
    expect(await storage.orgOperations.list('sample')).toEqual([])
  })
})

describe('/api/orgs/operations', () => {
  const base = { kind: 'push', targetLabel: 'scratch', params: {}, actor: 'user' } as const

  it('lists the current mode newest first and gets one by id (R12.3)', async () => {
    const first = await storage.orgOperations.create({ ...base, mode: 'sample', targetKey: 'org:a' })
    await new Promise((resolve) => setTimeout(resolve, 5))
    const second = await storage.orgOperations.create({ ...base, mode: 'sample', targetKey: 'org:b' })
    const other = await storage.orgOperations.create({ ...base, mode: 'cli', targetKey: 'org:a' })

    const listed = await json(await operationsRoute.GET())
    expect(listed.body.operations.map((op: { id: string }) => op.id)).toEqual([second.id, first.id])

    const got = await json(await operationRoute.GET(req(`/operations/${first.id}`), withId(first.id)))
    expect([got.status, got.body.operation.id]).toEqual([200, first.id])

    expect((await operationRoute.GET(req(`/operations/${other.id}`), withId(other.id))).status).toBe(404)
    expect((await operationRoute.GET(req('/operations/nope'), withId('nope'))).status).toBe(404)
  })

  it('never returns secrets stored by mistake', async () => {
    const secret = 'force://PlatformCLI::5Aep861secretToken@example.my.salesforce.com'
    const op = await storage.orgOperations.create({ ...base, mode: 'sample', targetKey: 'org:s', params: { accessToken: 'tok123' } })
    await storage.orgOperations.update(op.id, { status: 'failed', errorMessage: `Auth failed for ${secret}` })

    const listed = JSON.stringify(await (await operationsRoute.GET()).json())
    const got = JSON.stringify(await (await operationRoute.GET(req(`/operations/${op.id}`), withId(op.id))).json())
    for (const text of [listed, got]) {
      expect(text).not.toContain('5Aep861secretToken')
      expect(text).not.toContain('tok123')
    }
  })
})
