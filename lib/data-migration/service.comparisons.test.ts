// DataMigrationService comparison operations (bulk-data-migration task 11.3).
// The service runs against MemoryStorage and SampleDataGateway in sample mode. Stored
// comparisons are run by a MigrationExecutor over the same storage and gateway.
import { readFile, rm, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AuthorizedOrg } from '../salesforce/gateway'
import { MemoryStorage } from '../storage/memory'
import { COMPARISON_CSV_HEADER } from './compare'
import { createMigrationExecutor } from './executor'
import { SampleDataGateway } from './sample-data-gateway'
import { createDataMigrationService, type DataMigrationService } from './service'
import type { DataComparison, PlanObject } from './types'

const PROD = 'sample-prod@opendeploy.sample'
const DEV = 'sample-dev@opendeploy.sample'
const PROD_ORG_ID = '00D000000000001AAA'
const DEV_ORG_ID = '00D000000000002AAA'
const HOUR = 60 * 60 * 1000

let storage: MemoryStorage
let sample: SampleDataGateway
let service: DataMigrationService
let dataDir: string
let now: number
let orgs: AuthorizedOrg[]
let prodEnvId: string
let devEnvId: string

const authorized = (username: string, orgId: string): AuthorizedOrg => ({
  username,
  alias: null,
  orgId,
  instanceUrl: null,
  isSandbox: username === DEV,
  isScratch: false,
  connectedStatus: 'Connected',
  isDevHub: false,
  isExpired: false,
  expirationDate: null,
})

/** Contact upserted on Legacy_Id__c, with Phone masked. */
const contact: PlanObject = {
  object: 'Contact',
  fields: ['FirstName', 'LastName', 'Email', 'Phone', 'Legacy_Id__c'],
  filter: { condition: null, limit: null },
  operation: { kind: 'upsert', externalIdField: 'Legacy_Id__c' },
  lookupRules: {},
  maskingRules: { Phone: { kind: 'fixed', value: '000' } },
}

beforeEach(async () => {
  storage = new MemoryStorage()
  sample = new SampleDataGateway()
  dataDir = await mkdtemp(path.join(tmpdir(), 'dm-service-comparisons-'))
  now = Date.now()
  orgs = [authorized(PROD, PROD_ORG_ID), authorized(DEV, DEV_ORG_ID)]
  service = createDataMigrationService({
    storage: () => storage,
    gateway: async () => sample,
    mode: () => 'sample',
    now: () => now,
    orgs: async () => orgs,
    dataDir: () => dataDir,
  })
  const env = (label: string, username: string, orgType: 'production' | 'sandbox') =>
    storage.environments.create({ label, username, mode: 'sample', alias: null, orgType, instanceUrl: null })
  prodEnvId = (await env('Prod', PROD, 'production')).id
  devEnvId = (await env('Dev', DEV, 'sandbox')).id
})

afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true })
})

function value<T>(result: { ok: true; value: T } | { ok: false; error: { message: string } }): T {
  if (!result.ok) throw new Error(result.error.message)
  return result.value
}

async function plan(name: string, sourceEnvId: string, targetEnvId: string) {
  return value(await service.savePlan({ name, sourceEnvId, targetEnvId, objects: [contact] }))
}

/** Runs every stored comparison to its end with a MigrationExecutor. */
async function runStored(): Promise<void> {
  const executor = createMigrationExecutor({
    storage: () => storage,
    gateway: async () => sample,
    dataDir: () => dataDir,
    orgs: async () => orgs,
    sleep: async () => {},
  })
  await executor.tick()
  await executor.idle()
}

async function compared(planId: string): Promise<DataComparison> {
  const started = value(await service.startComparison({ planId }, 'user'))
  await runStored()
  return (await storage.dataComparisons.get(started.id))!
}

describe('startComparison', () => {
  it('stores a pending comparison of every Plan_Object with its defaults (R15.1, R15.4, R15.6)', async () => {
    const p = await plan('To dev', prodEnvId, devEnvId)
    const c = value(await service.startComparison({ planId: p.id }, 'user'))
    expect(c).toMatchObject({ status: 'pending', planId: p.id, sourceEnvId: prodEnvId, targetEnvId: devEnvId, actor: 'user' })
    const [spec] = c.spec.objects
    expect(spec.object).toBe('Contact')
    expect(spec.matchKey).toEqual({ kind: 'external_id', field: 'Legacy_Id__c' })
    // Plan fields without the masked Phone.
    expect([...spec.comparedFields].sort()).toEqual(['Email', 'FirstName', 'LastName', 'Legacy_Id__c'])
    expect(spec.targetFilter).toBeNull()
  })

  it('lets the Local_User include a masked field and set a target filter (R15.3, R15.6)', async () => {
    const p = await plan('To dev', prodEnvId, devEnvId)
    const c = value(
      await service.startComparison(
        { planId: p.id, objects: [{ object: 'Contact', comparedFields: ['phone', 'Email'], targetFilter: { condition: "LastName != 'x'", limit: null } }] },
        'user',
      ),
    )
    expect(c.spec.objects[0]).toMatchObject({ comparedFields: ['Phone', 'Email'], targetFilter: { condition: "LastName != 'x'", limit: null } })
  })

  it('needs a Match_Key for one object with no default, and checks the choices (R15.2, R15.5)', async () => {
    const one = (extra: object) => ({ sourceEnvId: prodEnvId, targetEnvId: devEnvId, object: { object: 'Contact', ...extra } })
    expect(await service.startComparison(one({}), 'user')).toMatchObject({
      ok: false,
      error: { code: 'invalid_plan', rule: 'match_key_required', object: 'Contact' },
    })
    expect(await service.startComparison(one({ matchKey: { kind: 'composite', fields: ['Nope__c'] } }), 'user')).toMatchObject({
      ok: false,
      error: { code: 'unknown_field', field: 'Nope__c' },
    })
    expect(
      await service.startComparison(one({ matchKey: { kind: 'composite', fields: ['FirstName', 'LastName', 'Email', 'Phone'] } }), 'user'),
    ).toMatchObject({ ok: false, error: { code: 'invalid_plan', rule: 'composite_key_size' } })
    expect(
      await service.startComparison(
        one({ matchKey: { kind: 'external_id', field: 'Legacy_Id__c' }, sourceFilter: { condition: 'SELECT', limit: null } }),
        'user',
      ),
    ).toMatchObject({ ok: false, error: { code: 'invalid_filter', rule: 'source' } })

    const c = value(await service.startComparison(one({ matchKey: { kind: 'composite', fields: ['firstname', 'LastName'] } }), 'agent'))
    expect(c.planId).toBeNull()
    expect(c.actor).toBe('agent')
    expect(c.spec.objects[0].matchKey).toEqual({ kind: 'composite', fields: ['FirstName', 'LastName'] })
    expect(c.spec.objects[0].comparedFields).not.toContain('Id')
    expect(c.spec.objects[0].comparedFields.length).toBeGreaterThan(0)
  })

  it('defaults to the ID_Map when it has entries for the object (R15.4)', async () => {
    await storage.idMap.putMany([
      { mode: 'sample', sourceOrgId: PROD_ORG_ID, targetOrgId: DEV_ORG_ID, object: 'Contact', sourceId: '003A', targetId: '003B', runId: null, origin: 'comparison' },
    ])
    const c = value(await service.startComparison({ sourceEnvId: prodEnvId, targetEnvId: devEnvId, object: { object: 'Contact' } }, 'user'))
    expect(c.spec.objects[0].matchKey).toEqual({ kind: 'id_map' })
  })

  it('refuses unavailable Environments and unknown plans or objects (R13.1)', async () => {
    const p = await plan('To dev', prodEnvId, devEnvId)
    orgs = [authorized(PROD, PROD_ORG_ID)]
    expect(await service.startComparison({ planId: p.id }, 'user')).toMatchObject({ ok: false, error: { code: 'environment_unavailable', rule: 'target' } })
    orgs = [authorized(PROD, PROD_ORG_ID), authorized(DEV, DEV_ORG_ID)]
    expect(await service.startComparison({ planId: 'missing' }, 'user')).toMatchObject({ ok: false, error: { code: 'not_found' } })
    expect(await service.startComparison({ planId: p.id, objects: [{ object: 'Account' }] }, 'user')).toMatchObject({
      ok: false,
      error: { code: 'unknown_object' },
    })
    expect(await storage.dataComparisons.listActive('sample')).toEqual([])
  })
})

describe('running, reading, and exporting a comparison', () => {
  it('is run by the executor, then shows counts, paged differences, and a CSV (R15.12, R15.13)', async () => {
    const p = await plan('To dev', prodEnvId, devEnvId)
    const done = await compared(p.id)
    expect(done.status).toBe('succeeded')
    // dev misses 5 base contacts, has 5 with a changed Email, and one extra contact.
    expect(done.counts?.Contact).toMatchObject({ only_in_source: 5, only_in_target: 1, different: 5, duplicate_key: 0 })

    const view = (await service.getComparison(done.id, { limit: 2 }))!
    expect(view).toMatchObject({ sourceLabel: 'Prod', targetLabel: 'Dev', onlyInSourceTotal: 5, canCopyMissing: true, requiresTypedLabel: false })
    expect(view.differences).toMatchObject({ object: 'Contact', offset: 0, limit: 2, hasMore: true })
    expect(view.differences!.items).toHaveLength(2)
    expect(view.differences!.items[0].fields[0]).toMatchObject({ field: 'Email' })
    const last = (await service.getComparison(done.id, { offset: 4, limit: 2 }))!
    expect(last.differences).toMatchObject({ offset: 4, hasMore: false })
    expect(last.differences!.items).toHaveLength(1)

    const exported = value(await service.exportComparison(done.id))
    expect(exported.rows).toBeGreaterThan(0)
    const csv = await readFile(exported.path, 'utf8')
    expect(csv.split(/\r?\n/)[0]).toBe(COMPARISON_CSV_HEADER.join(','))
    expect(await service.listComparisons()).toMatchObject([{ id: done.id }])
  })

  it('returns no page before the comparison finishes and null for an unknown id', async () => {
    const p = await plan('To dev', prodEnvId, devEnvId)
    const c = value(await service.startComparison({ planId: p.id }, 'user'))
    expect(await service.getComparison(c.id)).toMatchObject({ differences: null, canCopyMissing: false })
    expect(await service.exportComparison(c.id)).toMatchObject({ ok: false, error: { code: 'not_found' } })
    expect(await service.getComparison('missing')).toBeNull()
  })

  it('fails a stored comparison whose Environment is no longer authorized', async () => {
    const p = await plan('To dev', prodEnvId, devEnvId)
    const c = value(await service.startComparison({ planId: p.id }, 'user'))
    orgs = [authorized(PROD, PROD_ORG_ID)]
    await runStored()
    expect(await storage.dataComparisons.get(c.id)).toMatchObject({ status: 'failed' })
  })
})

describe('copyMissing (R16.1, R16.4, R13)', () => {
  it('starts a copy_missing run with the only in source records', async () => {
    const p = await plan('To dev', prodEnvId, devEnvId)
    const done = await compared(p.id)
    const run = value(await service.copyMissing(done.id))
    expect(run).toMatchObject({ kind: 'copy_missing', planId: p.id, comparisonId: done.id, sourceOrgId: PROD_ORG_ID, targetOrgId: DEV_ORG_ID })
    expect(run.onlySourceIds?.Contact).toHaveLength(5)
  })

  it('refuses a comparison older than 24 hours', async () => {
    const p = await plan('To dev', prodEnvId, devEnvId)
    const done = await compared(p.id)
    now += 25 * HOUR
    expect(await service.copyMissing(done.id)).toMatchObject({ ok: false, error: { code: 'comparison_stale' } })
    expect((await service.getComparison(done.id))?.canCopyMissing).toBe(false)
  })

  it('refuses a comparison without a plan and a busy target', async () => {
    const p = await plan('To dev', prodEnvId, devEnvId)
    const done = await compared(p.id)
    const one = value(
      await service.startComparison(
        { sourceEnvId: prodEnvId, targetEnvId: devEnvId, object: { object: 'Contact', matchKey: { kind: 'external_id', field: 'Legacy_Id__c' } } },
        'user',
      ),
    )
    await runStored()
    expect(await service.copyMissing(one.id)).toMatchObject({ ok: false, error: { code: 'not_found' } })

    const running = value(await service.startRun(p.id, {}, 'user'))
    const busy = await service.copyMissing(done.id)
    expect(busy).toMatchObject({ ok: false, error: { code: 'target_busy' } })
    expect(!busy.ok && busy.error.message).toContain(running.id)
  })

  it('needs the typed label for a production target and refuses agents there (R13.2, R13.3, R14.4)', async () => {
    const p = await plan('To prod', devEnvId, prodEnvId)
    const done = await compared(p.id)
    expect((await service.getComparison(done.id))?.requiresTypedLabel).toBe(true)
    expect(await service.copyMissing(done.id, 'prod')).toMatchObject({ ok: false, error: { code: 'confirmation_mismatch' } })
    expect(await service.copyMissing(done.id, 'Prod', 'agent')).toMatchObject({ ok: false, error: { code: 'production_migration_ui_only' } })
    expect(await storage.migrationRuns.listActive('sample')).toEqual([])
    expect(await service.copyMissing(done.id, 'Prod')).toMatchObject({ ok: true, value: { kind: 'copy_missing', actor: 'user' } })
  })
})
