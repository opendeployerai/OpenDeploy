/**
 * Basic checks of the Data_Migrator run routes and the Error_File download
 * (bulk-data-migration R6.1, R10.1, R10.3, R13.2) in sample mode on
 * MemoryStorage. Full route tests are task 13.4.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import * as dryRunRoute from '@/app/api/data/plans/[id]/dry-run/route'
import * as planRunsRoute from '@/app/api/data/plans/[id]/runs/route'
import * as cancelRoute from '@/app/api/data/runs/[id]/cancel/route'
import * as runRoute from '@/app/api/data/runs/[id]/route'
import * as errorsRoute from '@/app/api/data/runs/[id]/steps/[stepId]/errors/route'
import { resetConfigForTests } from '@/lib/config'
import { resetDataGatewayForTests } from '@/lib/data-migration'
import { getDataMigrationService, resetDataMigrationServiceForTests } from '@/lib/data-migration/service'
import type { PlanObject } from '@/lib/data-migration/types'
import { migrationWorkspace, writeWorkspaceFile } from '@/lib/data-migration/workspace'
import { resetOrgRegistryForTests } from '@/lib/environments/registry'
import { setOrgGatewayForTests } from '@/lib/salesforce'
import { resetStorageForTests, setStorageForTests } from '@/lib/storage'
import { MemoryStorage } from '@/lib/storage/memory'

const BASE = 'http://127.0.0.1:3000/api/data'

const account: PlanObject = {
  object: 'Account',
  fields: ['Name'],
  filter: { condition: null, limit: null },
  operation: { kind: 'insert' },
  lookupRules: {},
  maskingRules: {},
}

function req(pathname: string, method = 'POST', body?: unknown): Request {
  return new Request(`${BASE}${pathname}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

const ctx = <P extends Record<string, string>>(params: P) => ({ params: Promise.resolve(params) })

async function json(response: Response) {
  return { status: response.status, body: await response.json() }
}

let storage: MemoryStorage
let dataDir: string
let prodEnvId: string
let devEnvId: string
const previousEnv: Record<string, string | undefined> = {}

function resetAll() {
  resetDataMigrationServiceForTests()
  resetDataGatewayForTests()
  setOrgGatewayForTests(null)
  resetOrgRegistryForTests()
}

beforeEach(async () => {
  for (const key of ['OPENDEPLOY_ORG_SOURCE', 'OPENDEPLOY_DATA_DIR']) previousEnv[key] = process.env[key]
  dataDir = await mkdtemp(path.join(tmpdir(), 'od-data-run-routes-'))
  process.env.OPENDEPLOY_ORG_SOURCE = 'sample'
  process.env.OPENDEPLOY_DATA_DIR = dataDir
  resetConfigForTests()
  storage = new MemoryStorage()
  setStorageForTests(storage)
  resetAll()
  const env = (label: string, username: string, orgType: 'production' | 'sandbox') =>
    storage.environments.create({ label, username, mode: 'sample', alias: null, orgType, instanceUrl: null })
  prodEnvId = (await env('Prod', 'sample-prod@opendeploy.sample', 'production')).id
  devEnvId = (await env('Dev', 'sample-dev@opendeploy.sample', 'sandbox')).id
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

async function plan(sourceEnvId: string, targetEnvId: string) {
  const saved = await getDataMigrationService().savePlan({ name: 'Accounts', sourceEnvId, targetEnvId, objects: [account] })
  if (!saved.ok) throw new Error(saved.error.message)
  return saved.value
}

describe('run routes', () => {
  it('starts a dry run with 202 and lists it under the plan (R6.1, R10.1)', async () => {
    const p = await plan(prodEnvId, devEnvId)
    const started = await json(await dryRunRoute.POST(req(`/plans/${p.id}/dry-run`), ctx({ id: p.id })))
    expect(started.status).toBe(202)
    expect(started.body).toMatchObject({ kind: 'dry_run', status: 'pending', planId: p.id })

    const listed = await json(await planRunsRoute.GET(req(`/plans/${p.id}/runs`, 'GET'), ctx({ id: p.id })))
    expect(listed.status).toBe(200)
    expect(listed.body.runs.map((r: { id: string }) => r.id)).toEqual([started.body.id])

    const view = await json(await runRoute.GET(req(`/runs/${started.body.id}`, 'GET'), ctx({ id: started.body.id })))
    expect(view.status).toBe(200)
    expect(view.body).toMatchObject({ run: { id: started.body.id }, steps: [], children: [] })
  })

  it('needs the typed label for a production target (R13.2, R13.3)', async () => {
    const p = await plan(devEnvId, prodEnvId)
    const refused = await json(await planRunsRoute.POST(req(`/plans/${p.id}/runs`, 'POST', {}), ctx({ id: p.id })))
    expect(refused).toMatchObject({ status: 400, body: { code: 'confirmation_mismatch' } })

    const started = await json(
      await planRunsRoute.POST(req(`/plans/${p.id}/runs`, 'POST', { typedLabel: 'Prod' }), ctx({ id: p.id })),
    )
    expect(started).toMatchObject({ status: 202, body: { kind: 'run', status: 'pending' } })

    const canceled = await json(await cancelRoute.POST(req(`/runs/${started.body.id}/cancel`), ctx({ id: started.body.id })))
    expect(canceled.status).toBe(200)
  })

  it('returns 404 for an unknown run or plan', async () => {
    expect((await runRoute.GET(req('/runs/nope', 'GET'), ctx({ id: 'nope' }))).status).toBe(404)
    expect((await planRunsRoute.GET(req('/plans/nope/runs', 'GET'), ctx({ id: 'nope' }))).status).toBe(404)
    expect((await planRunsRoute.GET(req('/plans/x/runs?limit=0', 'GET'), ctx({ id: 'x' }))).status).toBe(400)
  })
})

describe('Error_File download', () => {
  it('streams the CSV as an uncached attachment (R10.3)', async () => {
    const p = await plan(prodEnvId, devEnvId)
    const started = await getDataMigrationService().startRun(p.id, {}, 'user')
    if (!started.ok) throw new Error(started.error.message)
    const run = started.value
    const file = 'errors/1-Account-load.csv'
    const csv = 'od:sourceId,od:outcome,od:error,Name\n001A,failed,bad,Acme\n'
    await writeWorkspaceFile(migrationWorkspace(run.id, dataDir), file, csv)
    const [step] = await storage.runSteps.createMany(run.id, [{ seq: 0, object: 'Account', kind: 'load' }])
    await storage.runSteps.update(step.id, { status: 'succeeded', counts: { processed: 1, failed: 1 }, errorFile: file })

    const response = await errorsRoute.GET(
      req(`/runs/${run.id}/steps/${step.id}/errors`, 'GET'),
      ctx({ id: run.id, stepId: step.id }),
    )
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('text/csv; charset=utf-8')
    expect(response.headers.get('content-disposition')).toMatch(/^attachment; filename="1-Account-load\.csv"/)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.text()).toBe(csv)

    const missing = await errorsRoute.GET(
      req(`/runs/${run.id}/steps/other/errors`, 'GET'),
      ctx({ id: run.id, stepId: 'other' }),
    )
    expect(await json(missing)).toMatchObject({ status: 404, body: { code: 'not_found' } })
  })
})
