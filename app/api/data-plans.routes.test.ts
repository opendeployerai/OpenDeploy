/**
 * Focused checks of the Data_Migrator plan routes (bulk-data-migration task
 * 13.1) and the error mapping in `lib/api/data-migration-errors.ts`, in sample
 * mode on MemoryStorage. The full route suite is task 13.4.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import * as describeRoute from '@/app/api/data/describe/route'
import * as filterCheckRoute from '@/app/api/data/filter-check/route'
import * as objectsRoute from '@/app/api/data/objects/route'
import * as duplicateRoute from '@/app/api/data/plans/[id]/duplicate/route'
import * as loadOrderRoute from '@/app/api/data/plans/[id]/load-order/route'
import * as planRoute from '@/app/api/data/plans/[id]/route'
import * as plansRoute from '@/app/api/data/plans/route'
import { dataMigrationErrorResponse, dataMigrationErrorStatus } from '@/lib/api/data-migration-errors'
import { resetConfigForTests } from '@/lib/config'
import { resetDataGatewayForTests } from '@/lib/data-migration'
import { resetDataMigrationServiceForTests } from '@/lib/data-migration/service'
import { resetOrgRegistryForTests } from '@/lib/environments/registry'
import { setOrgGatewayForTests } from '@/lib/salesforce'
import { resetSimulatedOrgsForTests } from '@/lib/salesforce/sample-orgs'
import { resetStorageForTests, setStorageForTests } from '@/lib/storage'
import { MemoryStorage } from '@/lib/storage/memory'

const BASE = 'http://127.0.0.1:3000/api/data'
const SOURCE = 'sample-prod@opendeploy.sample'
const TARGET = 'sample-dev@opendeploy.sample'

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

const withId = (id: string) => ({ params: Promise.resolve({ id }) })

const accountObject = {
  object: 'Account',
  fields: ['Name'],
  filter: { condition: null, limit: null },
  operation: { kind: 'insert' },
  lookupRules: {},
  maskingRules: {},
}

let storage: MemoryStorage
let previousOrgSource: string | undefined
let sourceEnvId: string
let targetEnvId: string

function resetAll() {
  resetDataMigrationServiceForTests()
  resetDataGatewayForTests()
  setOrgGatewayForTests(null)
  resetOrgRegistryForTests()
  resetSimulatedOrgsForTests()
}

beforeEach(async () => {
  previousOrgSource = process.env.OPENDEPLOY_ORG_SOURCE
  process.env.OPENDEPLOY_ORG_SOURCE = 'sample'
  resetConfigForTests()
  storage = new MemoryStorage()
  setStorageForTests(storage)
  resetAll()
  const env = (label: string, username: string, orgType: 'production' | 'sandbox') =>
    storage.environments.create({ label, username, mode: 'sample', alias: null, orgType, instanceUrl: null })
  sourceEnvId = (await env('Prod', SOURCE, 'production')).id
  targetEnvId = (await env('Dev', TARGET, 'sandbox')).id
})

afterEach(() => {
  resetAll()
  resetStorageForTests()
  if (previousOrgSource === undefined) delete process.env.OPENDEPLOY_ORG_SOURCE
  else process.env.OPENDEPLOY_ORG_SOURCE = previousOrgSource
  resetConfigForTests()
})

async function createPlan(name = 'Seed') {
  const res = await json(
    await plansRoute.POST(req('/plans', 'POST', { name, sourceEnvId, targetEnvId, objects: [accountObject] })),
  )
  expect(res.status).toBe(201)
  return res.body.plan as { id: string; name: string }
}

describe('dataMigrationErrorStatus', () => {
  it('maps each code to the design status', () => {
    expect(dataMigrationErrorStatus('invalid_plan_name')).toBe(400)
    expect(dataMigrationErrorStatus('plan_cycle')).toBe(400)
    expect(dataMigrationErrorStatus('production_migration_ui_only')).toBe(403)
    expect(dataMigrationErrorStatus('not_found')).toBe(404)
    expect(dataMigrationErrorStatus('target_busy')).toBe(409)
    expect(dataMigrationErrorStatus('plan_locked')).toBe(409)
    expect(dataMigrationErrorStatus('rollback_expired')).toBe(410)
    expect(dataMigrationErrorStatus('comparison_stale')).toBe(410)
    expect(dataMigrationErrorStatus('cli_error')).toBe(502)
    expect(dataMigrationErrorStatus('cli_error', 'not_installed')).toBe(503)
  })

  it('sends the CLI error kind but not its payload', async () => {
    const response = dataMigrationErrorResponse({
      code: 'cli_error',
      message: 'sf failed',
      cliError: { kind: 'not_installed', message: 'not found' } as never,
    })
    const { status, body } = await json(response)
    expect(status).toBe(503)
    expect(body).toEqual({ error: 'sf failed', code: 'cli_error', cliErrorKind: 'not_installed' })
  })
})

describe('/api/data/plans', () => {
  it('creates, lists, reads, updates, duplicates, and deletes a plan (R1.1, R1.2, R1.6, R1.7)', async () => {
    const plan = await createPlan()

    const list = await json(await plansRoute.GET())
    expect(list.status).toBe(200)
    expect(list.body.plans).toHaveLength(1)
    expect(list.body.plans[0]).toMatchObject({ id: plan.id, name: 'Seed', objectCount: 1 })

    const read = await json(await planRoute.GET(req(`/plans/${plan.id}`), withId(plan.id)))
    expect(read.body.plan).toMatchObject({ id: plan.id, sourceEnvId, targetEnvId })

    const updated = await json(
      await planRoute.PUT(
        req(`/plans/${plan.id}`, 'PUT', { name: 'Renamed', sourceEnvId, targetEnvId, objects: [accountObject] }),
        withId(plan.id),
      ),
    )
    expect(updated.status).toBe(200)
    expect(updated.body.plan).toMatchObject({ id: plan.id, name: 'Renamed' })

    const copy = await json(
      await duplicateRoute.POST(req(`/plans/${plan.id}/duplicate`, 'POST', { name: 'Copy' }), withId(plan.id)),
    )
    expect(copy.status).toBe(201)
    expect(copy.body.plan.id).not.toBe(plan.id)

    const removed = await json(await planRoute.DELETE(req(`/plans/${plan.id}`, 'DELETE'), withId(plan.id)))
    expect(removed).toEqual({ status: 200, body: { deleted: true } })
    const gone = await json(await planRoute.GET(req(`/plans/${plan.id}`), withId(plan.id)))
    expect(gone.status).toBe(404)
    expect(gone.body.code).toBe('not_found')
  })

  it('refuses a duplicate name and the same Environment twice with 400 (R1.3, R1.4)', async () => {
    await createPlan('Seed')
    const dup = await json(
      await plansRoute.POST(req('/plans', 'POST', { name: 'seed', sourceEnvId, targetEnvId, objects: [] })),
    )
    expect(dup.status).toBe(400)
    expect(dup.body.code).toBe('invalid_plan_name')

    const same = await json(
      await plansRoute.POST(req('/plans', 'POST', { name: 'Other', sourceEnvId, targetEnvId: sourceEnvId })),
    )
    expect(same.status).toBe(400)
    expect(same.body.code).toBe('same_environment')
  })

  it('rejects a body that is not a plan with 400 invalid_body', async () => {
    const res = await json(await plansRoute.POST(req('/plans', 'POST', { name: 1 })))
    expect(res.status).toBe(400)
    expect(res.body.code).toBe('invalid_body')
  })

  it('returns the Load_Order of a saved plan (R3.5)', async () => {
    const plan = await createPlan()
    const res = await json(await loadOrderRoute.GET(req(`/plans/${plan.id}/load-order`), withId(plan.id)))
    expect(res.status).toBe(200)
    expect(res.body.order).toEqual(['Account'])
  })
})

describe('/api/data/objects, /describe, /filter-check', () => {
  it('offers objects for two Environments (R2.1) and needs both', async () => {
    const res = await json(await objectsRoute.GET(req(`/objects?source=${sourceEnvId}&target=${targetEnvId}`)))
    expect(res.status).toBe(200)
    expect(res.body.objects.map((o: { name: string }) => o.name)).toContain('Account')

    const missing = await json(await objectsRoute.GET(req(`/objects?source=${sourceEnvId}`)))
    expect(missing.status).toBe(400)
  })

  it('describes an object (R2.3) and maps an unknown Environment to an error', async () => {
    const res = await json(
      await describeRoute.GET(req(`/describe?source=${sourceEnvId}&target=${targetEnvId}&object=Account`)),
    )
    expect(res.status).toBe(200)
    expect(res.body.object).toBe('Account')
    expect(res.body.fields.length).toBeGreaterThan(0)

    const unknown = await json(
      await describeRoute.GET(req(`/describe?source=nope&target=${targetEnvId}&object=Account`)),
    )
    expect(unknown.status).toBeGreaterThanOrEqual(400)
    expect(unknown.body.code).toBeTypeOf('string')
  })

  it('counts filter matches (R2.9) and refuses a bad filter with 400', async () => {
    const ok = await json(
      await filterCheckRoute.POST(
        req('/filter-check', 'POST', { sourceEnvId, object: 'Account', filter: { condition: null, limit: null } }),
      ),
    )
    expect(ok.status).toBe(200)
    expect(ok.body.count).toBeTypeOf('number')

    const bad = await json(
      await filterCheckRoute.POST(
        req('/filter-check', 'POST', {
          sourceEnvId,
          object: 'Account',
          filter: { condition: 'Name = 1; DELETE', limit: null },
        }),
      ),
    )
    expect(bad.status).toBe(400)
    expect(bad.body.code).toBe('invalid_filter')
  })
})
