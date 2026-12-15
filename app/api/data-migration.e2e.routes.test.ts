/**
 * Route tests of the Data_Migrator in sample mode (bulk-data-migration task
 * 13.4): end-to-end flows through the routes with a real MigrationExecutor
 * over MemoryStorage and the same SampleDataGateway the routes use, the
 * error codes the routes can return, plan locking (R1.8), target busy
 * (R13.5), unavailable Environments (R13.1), the typed label (R13.3), stale
 * comparisons (R16.4), and the Host and Origin guard of `proxy.ts` on every
 * `/api/data/*` path, including the downloads (R10.3).
 *
 * Request validation and not-found paths of single routes are in
 * `data-plans.routes.test.ts`, `data-runs.routes.test.ts`, and
 * `data/comparisons/comparisons.routes.test.ts`.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { NextRequest } from 'next/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import * as copyRoute from '@/app/api/data/comparisons/[id]/copy/route'
import * as exportRoute from '@/app/api/data/comparisons/[id]/export/route'
import * as comparisonRoute from '@/app/api/data/comparisons/[id]/route'
import * as comparisonsRoute from '@/app/api/data/comparisons/route'
import * as dryRunRoute from '@/app/api/data/plans/[id]/dry-run/route'
import * as planRoute from '@/app/api/data/plans/[id]/route'
import * as planRunsRoute from '@/app/api/data/plans/[id]/runs/route'
import * as plansRoute from '@/app/api/data/plans/route'
import * as cancelRoute from '@/app/api/data/runs/[id]/cancel/route'
import * as retryRoute from '@/app/api/data/runs/[id]/retry/route'
import * as rollbackRoute from '@/app/api/data/runs/[id]/rollback/route'
import * as runRoute from '@/app/api/data/runs/[id]/route'
import * as errorsRoute from '@/app/api/data/runs/[id]/steps/[stepId]/errors/route'
import { resetConfigForTests } from '@/lib/config'
import { resetDataGatewayForTests, setDataGatewayForTests } from '@/lib/data-migration'
import { COMPARISON_CSV_HEADER } from '@/lib/data-migration/compare'
import { parseCsv } from '@/lib/data-migration/csv'
import { createMigrationExecutor } from '@/lib/data-migration/executor'
import { ERROR_OUTCOME_COLUMN, ERROR_SOURCE_ID_COLUMN } from '@/lib/data-migration/run-stages'
import { SampleDataGateway } from '@/lib/data-migration/sample-data-gateway'
import { resetDataMigrationServiceForTests } from '@/lib/data-migration/service'
import type { PlanObject } from '@/lib/data-migration/types'
import { resetOrgRegistryForTests } from '@/lib/environments/registry'
import { serverPort } from '@/lib/request-guard'
import { setOrgGatewayForTests } from '@/lib/salesforce'
import { resetSimulatedOrgsForTests } from '@/lib/salesforce/sample-orgs'
import { resetStorageForTests, setStorageForTests } from '@/lib/storage'
import { MemoryStorage } from '@/lib/storage/memory'
import { config as proxyConfig, proxy } from '@/proxy'

const ORIGIN = 'http://127.0.0.1:3000'
const BASE = `${ORIGIN}/api/data`
const PROD = 'sample-prod@opendeploy.sample'
const DEV = 'sample-dev@opendeploy.sample'
const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR

const account: PlanObject = {
  object: 'Account',
  fields: ['Name'],
  filter: { condition: null, limit: null },
  operation: { kind: 'insert' },
  lookupRules: {},
  maskingRules: {},
}

/** Contact upserted on Legacy_Id__c, with Phone masked (as in service.comparisons.test.ts). */
const contact: PlanObject = {
  object: 'Contact',
  fields: ['FirstName', 'LastName', 'Email', 'Phone', 'Legacy_Id__c'],
  filter: { condition: null, limit: null },
  operation: { kind: 'upsert', externalIdField: 'Legacy_Id__c' },
  lookupRules: {},
  maskingRules: { Phone: { kind: 'fixed', value: '000' } },
}

function req(pathname: string, method = 'GET', body?: unknown): Request {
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
let sample: SampleDataGateway
let dataDir: string
let prodEnvId: string
let devEnvId: string
const previousEnv: Record<string, string | undefined> = {}

function resetAll() {
  resetDataMigrationServiceForTests()
  resetDataGatewayForTests()
  setOrgGatewayForTests(null)
  resetOrgRegistryForTests()
  resetSimulatedOrgsForTests()
}

beforeEach(async () => {
  for (const key of ['OPENDEPLOY_ORG_SOURCE', 'OPENDEPLOY_DATA_DIR']) previousEnv[key] = process.env[key]
  dataDir = await mkdtemp(path.join(tmpdir(), 'od-data-e2e-routes-'))
  process.env.OPENDEPLOY_ORG_SOURCE = 'sample'
  process.env.OPENDEPLOY_DATA_DIR = dataDir
  resetConfigForTests()
  storage = new MemoryStorage()
  setStorageForTests(storage)
  resetAll()
  // The routes' service and the executor share this gateway, so injected
  // failures and loaded records are seen by both.
  sample = new SampleDataGateway()
  setDataGatewayForTests(sample)
  const env = (label: string, username: string, orgType: 'production' | 'sandbox') =>
    storage.environments.create({ label, username, mode: 'sample', alias: null, orgType, instanceUrl: null })
  prodEnvId = (await env('Prod', PROD, 'production')).id
  devEnvId = (await env('Dev', DEV, 'sandbox')).id
})

afterEach(async () => {
  vi.useRealTimers()
  resetAll()
  resetStorageForTests()
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  resetConfigForTests()
  await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

/** Runs every pending run and comparison to its end with a real MigrationExecutor. */
async function drain(): Promise<void> {
  const executor = createMigrationExecutor({
    storage: () => storage,
    gateway: async () => sample,
    dataDir: () => dataDir,
    sleep: async () => undefined,
    pollDelayMs: 0,
  })
  await executor.tick()
  await executor.idle()
}

/** Moves the service clock forward. The service is recreated so it reads the fake clock. */
function advanceClock(ms: number) {
  const target = Date.now() + ms
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(target)
  resetDataMigrationServiceForTests()
}

async function createPlan(name: string, sourceEnvId: string, targetEnvId: string, objects: PlanObject[]) {
  const res = await json(await plansRoute.POST(req('/plans', 'POST', { name, sourceEnvId, targetEnvId, objects })))
  expect(res.status).toBe(201)
  return res.body.plan as { id: string }
}

async function startRun(planId: string, body: object = {}) {
  return json(await planRunsRoute.POST(req(`/plans/${planId}/runs`, 'POST', body), ctx({ id: planId })))
}

async function runView(runId: string) {
  return json(await runRoute.GET(req(`/runs/${runId}`), ctx({ id: runId })))
}

describe('a Migration_Run with row failures, then retry and rollback', () => {
  it('downloads the Error_File, retries the failed rows, and rolls the run back (R10.1, R10.2, R10.3, R10.6, R12.1, R12.2)', async () => {
    const devAccountsBefore = sample.records(DEV, 'Account').length
    sample.injectRowFailures({ sobject: 'Account', op: 'insert', match: (row) => row.Name === 'Globex' })
    const plan = await createPlan('Accounts', prodEnvId, devEnvId, [account])

    const started = await startRun(plan.id)
    expect(started).toMatchObject({ status: 202, body: { kind: 'run', status: 'pending' } })
    const runId = started.body.id as string
    await drain()

    const view = await runView(runId)
    expect(view.status).toBe(200)
    expect(view.body.run.status).toBe('partially_succeeded')
    const load = view.body.steps.find((s: { kind: string; object: string }) => s.kind === 'load' && s.object === 'Account')
    expect(load.counts).toMatchObject({ failed: 1 })
    expect(load.errorFile).toEqual(expect.any(String))

    // Error_File download of the real row failure (R10.2, R10.3).
    const download = await errorsRoute.GET(req(`/runs/${runId}/steps/${load.id}/errors`), ctx({ id: runId, stepId: load.id }))
    expect(download.status).toBe(200)
    expect(download.headers.get('content-type')).toBe('text/csv; charset=utf-8')
    expect(download.headers.get('content-disposition')).toMatch(/^attachment; filename="[^"]+\.csv"/)
    expect(download.headers.get('cache-control')).toBe('no-store')
    const [header, ...rows] = parseCsv(await download.text())
    expect(header.slice(0, 2)).toEqual([ERROR_SOURCE_ID_COLUMN, ERROR_OUTCOME_COLUMN])
    const globex = sample.records(PROD, 'Account').find((a) => a.Name === 'Globex')!
    expect(rows).toHaveLength(1)
    expect(rows[0].slice(0, 2)).toEqual([globex.Id, 'failed'])
    expect(rows[0][header.indexOf('Name')]).toBe('Globex')

    // A step without an Error_File is 404.
    const exportStep = view.body.steps.find((s: { kind: string }) => s.kind === 'export')
    const noFile = await errorsRoute.GET(req(`/runs/${runId}/steps/${exportStep.id}/errors`), ctx({ id: runId, stepId: exportStep.id }))
    expect(await json(noFile)).toMatchObject({ status: 404, body: { code: 'not_found' } })

    // Retry the failed row once the validation no longer rejects it (R10.6).
    sample.clearInjectedFailures()
    const retried = await json(await retryRoute.POST(req(`/runs/${runId}/retry`, 'POST', {}), ctx({ id: runId })))
    expect(retried).toMatchObject({ status: 202, body: { kind: 'retry', parentRunId: runId, status: 'pending' } })
    await drain()
    const retryView = await runView(retried.body.id)
    expect(retryView.body.run.status).toBe('succeeded')
    expect(sample.records(DEV, 'Account').some((a) => a.Name === 'Globex')).toBe(true)
    expect((await runView(runId)).body.children).toEqual([
      expect.objectContaining({ id: retried.body.id, kind: 'retry', status: 'succeeded', rolledBack: false }),
    ])

    // The original run cannot be retried twice; the error names the Retry_Run to retry instead.
    const twice = await json(await retryRoute.POST(req(`/runs/${runId}/retry`, 'POST', {}), ctx({ id: runId })))
    expect(twice).toMatchObject({ status: 409, body: { code: 'nothing_to_retry', rule: 'already_retried' } })
    expect(twice.body.error).toContain(retried.body.id)

    // A run without failed rows has nothing to retry.
    const nothing = await json(await retryRoute.POST(req(`/runs/${retried.body.id}/retry`, 'POST', {}), ctx({ id: retried.body.id })))
    expect(nothing).toMatchObject({ status: 409, body: { code: 'nothing_to_retry' } })

    // Rollback preview covers the run and its retry (R12.1).
    const inserted = sample.records(PROD, 'Account').length
    const preview = await json(await rollbackRoute.GET(req(`/runs/${runId}/rollback`), ctx({ id: runId })))
    expect(preview.status).toBe(200)
    expect(preview.body).toMatchObject({ runId, insertedTotal: inserted, updatedTotal: 0, targetLabel: 'Dev', requiresTypedLabel: false })
    expect(preview.body.runIds).toEqual(expect.arrayContaining([runId, retried.body.id]))
    expect(sample.records(DEV, 'Account')).toHaveLength(devAccountsBefore + inserted)

    const rollback = await json(await rollbackRoute.POST(req(`/runs/${runId}/rollback`, 'POST', {}), ctx({ id: runId })))
    expect(rollback).toMatchObject({ status: 202, body: { kind: 'rollback', parentRunId: runId } })
    await drain()
    expect((await runView(rollback.body.id)).body.run.status).toBe('succeeded')
    expect(sample.records(DEV, 'Account')).toHaveLength(devAccountsBefore)

    // A dry run cannot be rolled back or retried.
    const dry = await json(await dryRunRoute.POST(req(`/plans/${plan.id}/dry-run`, 'POST'), ctx({ id: plan.id })))
    expect(dry.status).toBe(202)
    await drain()
    expect(await json(await rollbackRoute.GET(req(`/runs/${dry.body.id}/rollback`), ctx({ id: dry.body.id })))).toMatchObject({
      status: 404,
      body: { code: 'not_found' },
    })
    expect(await json(await retryRoute.POST(req(`/runs/${dry.body.id}/retry`, 'POST', {}), ctx({ id: dry.body.id })))).toMatchObject({
      status: 409,
      body: { code: 'nothing_to_retry' },
    })

    // Rollback data is kept for 30 days (R12.7).
    advanceClock(31 * DAY)
    expect(await json(await rollbackRoute.GET(req(`/runs/${runId}/rollback`), ctx({ id: runId })))).toMatchObject({
      status: 410,
      body: { code: 'rollback_expired' },
    })
    expect(await json(await rollbackRoute.POST(req(`/runs/${runId}/rollback`, 'POST', {}), ctx({ id: runId })))).toMatchObject({
      status: 410,
      body: { code: 'rollback_expired' },
    })
  })

  it('needs the typed label for retry and rollback on a production target (R13.2, R13.3)', async () => {
    const plan = await createPlan('To prod', devEnvId, prodEnvId, [account])
    const started = await startRun(plan.id, { typedLabel: 'Prod' })
    expect(started.status).toBe(202)
    await drain()
    const runId = started.body.id as string
    expect((await runView(runId)).body.run.status).toBe('succeeded')

    for (const body of [{}, { typedLabel: 'prod' }]) {
      expect(await json(await rollbackRoute.POST(req(`/runs/${runId}/rollback`, 'POST', body), ctx({ id: runId })))).toMatchObject({
        status: 400,
        body: { code: 'confirmation_mismatch' },
      })
    }
    const preview = await json(await rollbackRoute.GET(req(`/runs/${runId}/rollback`), ctx({ id: runId })))
    expect(preview.body).toMatchObject({ targetLabel: 'Prod', requiresTypedLabel: true })

    const rollback = await json(await rollbackRoute.POST(req(`/runs/${runId}/rollback`, 'POST', { typedLabel: 'Prod' }), ctx({ id: runId })))
    expect(rollback).toMatchObject({ status: 202, body: { kind: 'rollback' } })
  })
})

describe('plan locking, target busy, and unavailable Environments', () => {
  it('locks the plan and the target while a run is active, and frees both after cancel (R1.8, R10.7, R13.5)', async () => {
    const plan = await createPlan('Accounts', prodEnvId, devEnvId, [account])
    const other = await createPlan('Contacts', prodEnvId, devEnvId, [contact])
    const started = await startRun(plan.id)
    expect(started.status).toBe(202)
    const runId = started.body.id as string

    // Plan locking (R1.8).
    const update = { name: 'Renamed', sourceEnvId: prodEnvId, targetEnvId: devEnvId, objects: [account] }
    const locked = await json(await planRoute.PUT(req(`/plans/${plan.id}`, 'PUT', update), ctx({ id: plan.id })))
    expect(locked).toMatchObject({ status: 409, body: { code: 'plan_locked' } })
    expect(locked.body.error).toContain(runId)
    expect(await json(await planRoute.DELETE(req(`/plans/${plan.id}`, 'DELETE'), ctx({ id: plan.id })))).toMatchObject({
      status: 409,
      body: { code: 'plan_locked' },
    })

    // Target busy for another plan, a second run of the same plan, and a retry of the active run (R13.5).
    for (const id of [other.id, plan.id]) {
      const busy = await startRun(id)
      expect(busy).toMatchObject({ status: 409, body: { code: 'target_busy' } })
      expect(busy.body.error).toContain(runId)
    }
    expect(await json(await retryRoute.POST(req(`/runs/${runId}/retry`, 'POST', {}), ctx({ id: runId })))).toMatchObject({
      status: 409,
      body: { code: 'target_busy' },
    })

    // Cancel before the executor picks it up; the executor ends it as canceled (R10.7).
    expect((await json(await cancelRoute.POST(req(`/runs/${runId}/cancel`, 'POST'), ctx({ id: runId })))).status).toBe(200)
    await drain()
    expect((await runView(runId)).body.run.status).toBe('canceled')

    const saved = await json(await planRoute.PUT(req(`/plans/${plan.id}`, 'PUT', update), ctx({ id: plan.id })))
    expect(saved).toMatchObject({ status: 200, body: { plan: { name: 'Renamed' } } })
    expect((await startRun(other.id)).status).toBe(202)
  })

  it('refuses a plan without objects and a removed Environment (R13.1)', async () => {
    const empty = await createPlan('Empty', prodEnvId, devEnvId, [])
    expect(await startRun(empty.id)).toMatchObject({ status: 400, body: { code: 'invalid_plan' } })

    const plan = await createPlan('Accounts', prodEnvId, devEnvId, [account])
    await storage.environments.remove(devEnvId)
    expect(await startRun(plan.id)).toMatchObject({ status: 409, body: { code: 'environment_unavailable' } })
    expect(await json(await dryRunRoute.POST(req(`/plans/${plan.id}/dry-run`, 'POST'), ctx({ id: plan.id })))).toMatchObject({
      status: 409,
      body: { code: 'environment_unavailable' },
    })
    expect(await json(await comparisonsRoute.POST(req('/comparisons', 'POST', { planId: plan.id })))).toMatchObject({
      status: 409,
      body: { code: 'environment_unavailable' },
    })
    expect(await storage.migrationRuns.listActive('sample')).toEqual([])
  })
})

describe('a Data_Comparison, its CSV export, and copy missing', () => {
  async function compared(planId: string): Promise<string> {
    const started = await json(await comparisonsRoute.POST(req('/comparisons', 'POST', { planId })))
    expect(started).toMatchObject({ status: 202, body: { status: 'pending', planId } })
    await drain()
    return started.body.id as string
  }

  it('compares, downloads the CSV, copies the missing records, and then has nothing to copy (R15.1, R15.12, R15.13, R16.1)', async () => {
    const plan = await createPlan('Contacts', prodEnvId, devEnvId, [contact])
    const id = await compared(plan.id)

    const view = await json(await comparisonRoute.GET(req(`/comparisons/${id}?limit=2`), ctx({ id })))
    expect(view.status).toBe(200)
    expect(view.body).toMatchObject({ sourceLabel: 'Prod', targetLabel: 'Dev', onlyInSourceTotal: 5, canCopyMissing: true })
    expect(view.body.differences).toMatchObject({ object: 'Contact', offset: 0, limit: 2, hasMore: true })
    const listed = await json(await comparisonsRoute.GET(req('/comparisons')))
    expect(listed.body.comparisons.map((c: { id: string }) => c.id)).toEqual([id])

    const exported = await exportRoute.GET(req(`/comparisons/${id}/export`), ctx({ id }))
    expect(exported.status).toBe(200)
    expect(exported.headers.get('content-type')).toBe('text/csv; charset=utf-8')
    expect(exported.headers.get('content-disposition')).toMatch(/^attachment; filename="[A-Za-z0-9._-]+"$/)
    expect(exported.headers.get('cache-control')).toBe('no-store')
    const csv = await exported.text()
    const [header, ...rows] = parseCsv(csv)
    expect(header).toEqual([...COMPARISON_CSV_HEADER])
    expect(rows.length).toBe(Number(exported.headers.get('x-export-rows')))
    expect(rows.length).toBeGreaterThan(0)

    const devContactsBefore = sample.records(DEV, 'Contact').length
    const copy = await json(await copyRoute.POST(req(`/comparisons/${id}/copy`, 'POST', {}), ctx({ id })))
    expect(copy).toMatchObject({ status: 202, body: { kind: 'copy_missing', planId: plan.id, comparisonId: id, status: 'pending' } })
    await drain()
    expect((await runView(copy.body.id)).body.run.status).toBe('succeeded')
    expect(sample.records(DEV, 'Contact')).toHaveLength(devContactsBefore + 5)

    const again = await compared(plan.id)
    const afterView = await json(await comparisonRoute.GET(req(`/comparisons/${again}`), ctx({ id: again })))
    expect(afterView.body.onlyInSourceTotal).toBe(0)
    expect(await json(await copyRoute.POST(req(`/comparisons/${again}/copy`, 'POST', {}), ctx({ id: again })))).toMatchObject({
      status: 409,
      body: { code: 'nothing_to_copy' },
    })
  })

  it('refuses export and copy before the comparison finishes', async () => {
    const plan = await createPlan('Contacts', prodEnvId, devEnvId, [contact])
    const started = await json(await comparisonsRoute.POST(req('/comparisons', 'POST', { planId: plan.id })))
    const id = started.body.id as string
    expect(await json(await exportRoute.GET(req(`/comparisons/${id}/export`), ctx({ id })))).toMatchObject({
      status: 404,
      body: { code: 'not_found' },
    })
    expect(await json(await copyRoute.POST(req(`/comparisons/${id}/copy`, 'POST', {}), ctx({ id })))).toMatchObject({
      status: 404,
      body: { code: 'not_found' },
    })
  })

  it('refuses copy while the target is busy and after 24 hours (R13.5, R16.4)', async () => {
    const plan = await createPlan('Contacts', prodEnvId, devEnvId, [contact])
    const id = await compared(plan.id)

    const running = await startRun(plan.id)
    expect(running.status).toBe(202)
    const busy = await json(await copyRoute.POST(req(`/comparisons/${id}/copy`, 'POST', {}), ctx({ id })))
    expect(busy).toMatchObject({ status: 409, body: { code: 'target_busy' } })
    expect(busy.body.error).toContain(running.body.id)
    await json(await cancelRoute.POST(req(`/runs/${running.body.id}/cancel`, 'POST'), ctx({ id: running.body.id })))
    await drain()

    advanceClock(25 * HOUR)
    expect(await json(await copyRoute.POST(req(`/comparisons/${id}/copy`, 'POST', {}), ctx({ id })))).toMatchObject({
      status: 410,
      body: { code: 'comparison_stale' },
    })
    expect((await json(await comparisonRoute.GET(req(`/comparisons/${id}`), ctx({ id })))).body.canCopyMissing).toBe(false)
  })

  it('needs the typed label to copy into a production target (R13.2, R13.3)', async () => {
    const plan = await createPlan('To prod', devEnvId, prodEnvId, [contact])
    const id = await compared(plan.id)
    expect((await json(await comparisonRoute.GET(req(`/comparisons/${id}`), ctx({ id })))).body.requiresTypedLabel).toBe(true)
    for (const body of [{}, { typedLabel: 'prod' }]) {
      expect(await json(await copyRoute.POST(req(`/comparisons/${id}/copy`, 'POST', body), ctx({ id })))).toMatchObject({
        status: 400,
        body: { code: 'confirmation_mismatch' },
      })
    }
    expect(await storage.migrationRuns.listActive('sample')).toEqual([])
    expect(await json(await copyRoute.POST(req(`/comparisons/${id}/copy`, 'POST', { typedLabel: 'Prod' }), ctx({ id })))).toMatchObject({
      status: 202,
      body: { kind: 'copy_missing', actor: 'user' },
    })
  })
})

// ---------------------------------------------------------------------------
// Host and Origin guard (proxy.ts, R10.3)

const DATA_PATHS: [method: string, pathname: string][] = [
  ['GET', '/api/data/plans'],
  ['POST', '/api/data/plans'],
  ['GET', '/api/data/plans/p1'],
  ['PUT', '/api/data/plans/p1'],
  ['DELETE', '/api/data/plans/p1'],
  ['POST', '/api/data/plans/p1/duplicate'],
  ['GET', '/api/data/plans/p1/load-order'],
  ['POST', '/api/data/plans/p1/dry-run'],
  ['GET', '/api/data/plans/p1/runs'],
  ['POST', '/api/data/plans/p1/runs'],
  ['GET', '/api/data/objects'],
  ['GET', '/api/data/describe'],
  ['POST', '/api/data/filter-check'],
  ['GET', '/api/data/runs/r1'],
  ['POST', '/api/data/runs/r1/cancel'],
  ['POST', '/api/data/runs/r1/retry'],
  ['GET', '/api/data/runs/r1/rollback'],
  ['POST', '/api/data/runs/r1/rollback'],
  ['GET', '/api/data/runs/r1/steps/s1/errors'],
  ['GET', '/api/data/comparisons'],
  ['POST', '/api/data/comparisons'],
  ['GET', '/api/data/comparisons/c1'],
  ['GET', '/api/data/comparisons/c1/export'],
  ['POST', '/api/data/comparisons/c1/copy'],
]

const DOWNLOADS = ['/api/data/runs/r1/steps/s1/errors', '/api/data/comparisons/c1/export']

describe('proxy Host and Origin guard for /api/data/*', () => {
  const port = serverPort()
  const local = [`127.0.0.1:${port}`, `localhost:${port}`]
  const guarded = (method: string, pathname: string, headers: Record<string, string>) =>
    proxy(new NextRequest(`http://${local[0]}${pathname}`, { method, headers }))
  const passes = (response: Response) => response.headers.get('x-middleware-next') === '1'

  it('covers every Data_Migrator route', () => {
    expect(proxyConfig.matcher).toContain('/api/:path*')
  })

  it('lets local same-origin requests through on every path', () => {
    for (const [method, pathname] of DATA_PATHS) {
      for (const host of local) {
        expect(passes(guarded(method, pathname, { host, origin: `http://${host}` })), `${method} ${pathname} via ${host}`).toBe(true)
      }
    }
  })

  it('rejects a foreign Host with 403 on every path, so downloads are not served to rebound domains (R10.3)', () => {
    for (const [method, pathname] of DATA_PATHS) {
      for (const host of ['evil.example:3000', '192.168.1.5:3000', `127.0.0.1:${port + 1}`]) {
        const response = guarded(method, pathname, { host, origin: `http://${host}` })
        expect(response.status, `${method} ${pathname} via ${host}`).toBe(403)
        expect(passes(response)).toBe(false)
      }
    }
    for (const pathname of DOWNLOADS) {
      expect(guarded('GET', pathname, {}).status, `${pathname} without Host`).toBe(403)
    }
  })

  it('rejects state-changing requests with a foreign or missing Origin with 403', () => {
    for (const [method, pathname] of DATA_PATHS.filter(([m]) => m !== 'GET')) {
      for (const origin of ['https://evil.example', `http://localhost:${port}`, null]) {
        const headers: Record<string, string> = { host: local[0] }
        if (origin) headers.origin = origin
        expect(guarded(method, pathname, headers).status, `${method} ${pathname} from ${origin}`).toBe(403)
      }
    }
  })

  it('allows local download reads with no or a foreign Origin, which the browser cannot read back', () => {
    for (const pathname of DOWNLOADS) {
      expect(passes(guarded('GET', pathname, { host: local[0] }))).toBe(true)
      expect(passes(guarded('GET', pathname, { host: local[0], origin: 'https://evil.example' }))).toBe(true)
    }
  })
})
