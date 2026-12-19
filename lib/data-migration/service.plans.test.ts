// DataMigrationService plan operations (bulk-data-migration task 11.1).
// The service runs against MemoryStorage and SampleDataGateway in sample mode.
import { beforeEach, describe, expect, it } from 'vitest'
import { OrgGatewayError } from '../salesforce/gateway'
import { MemoryStorage } from '../storage/memory'
import type { DataGateway } from './gateway'
import { SampleDataGateway } from './sample-data-gateway'
import { createDataMigrationService, gatewayFailure, type DataMigrationService } from './service'
import type { PlanObject } from './types'

const SOURCE = 'sample-prod@opendeploy.sample'
const TARGET = 'sample-dev@opendeploy.sample'

let storage: MemoryStorage
let sample: SampleDataGateway
let gatewayCalls: string[]
let service: DataMigrationService
let sourceEnvId: string
let targetEnvId: string

const object = (name: string, fields: string[], extra: Partial<PlanObject> = {}): PlanObject => ({
  object: name,
  fields,
  filter: { condition: null, limit: null },
  operation: { kind: 'insert' },
  lookupRules: {},
  maskingRules: {},
  ...extra,
})

/** The sample gateway, recording the name of every call. */
function recordingGateway(): DataGateway {
  return new Proxy(sample, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver)
      if (typeof value !== 'function') return value
      return (...args: unknown[]) => {
        gatewayCalls.push(String(prop))
        return value.apply(target, args)
      }
    },
  })
}

beforeEach(async () => {
  storage = new MemoryStorage()
  sample = new SampleDataGateway()
  gatewayCalls = []
  service = createDataMigrationService({
    storage: () => storage,
    gateway: async () => recordingGateway(),
    mode: () => 'sample',
    now: () => Date.parse('2026-01-01T00:00:00Z'),
  })
  const env = (label: string, username: string, orgType: 'production' | 'sandbox') =>
    storage.environments.create({ label, username, mode: 'sample', alias: null, orgType, instanceUrl: null })
  sourceEnvId = (await env('Prod', SOURCE, 'production')).id
  targetEnvId = (await env('Dev', TARGET, 'sandbox')).id
})

async function savedPlan(name = 'Seed', objects: PlanObject[] = [object('Account', ['Name'])]) {
  const saved = await service.savePlan({ name, sourceEnvId, targetEnvId, objects })
  if (!saved.ok) throw new Error(saved.error.message)
  return saved.value
}

async function startRun(planId: string, kind: 'run' | 'dry_run' = 'run') {
  const plan = (await storage.migrationPlans.get(planId))!
  const created = await storage.migrationRuns.create({
    mode: 'sample',
    planId,
    kind,
    planSnapshot: plan,
    sourceEnvId,
    targetEnvId,
    sourceOrgId: '00D000000000001AAA',
    targetOrgId: '00D000000000002AAA',
    actor: 'user',
  })
  if (!created.ok) throw new Error('run refused')
  return created.run
}

describe('savePlan', () => {
  it('stores a new plan with defaults and skipMigrated on (R1.5, R11.5)', async () => {
    const plan = await savedPlan('  Seed  ')
    expect(plan).toMatchObject({ mode: 'sample', name: 'Seed', sourceEnvId, targetEnvId, options: { skipMigrated: true } })
    expect(await service.getPlan(plan.id)).toEqual(plan)
  })

  it('rejects a missing name, a long name, and a duplicate name ignoring case (R1.2, R1.3)', async () => {
    await savedPlan('Seed')
    const empty = await service.savePlan({ name: '  ', sourceEnvId, targetEnvId })
    const long = await service.savePlan({ name: 'x'.repeat(81), sourceEnvId, targetEnvId })
    const dup = await service.savePlan({ name: ' SEED ', sourceEnvId, targetEnvId })
    expect(empty).toMatchObject({ ok: false, error: { code: 'invalid_plan_name', rule: 'empty' } })
    expect(long).toMatchObject({ ok: false, error: { code: 'invalid_plan_name', rule: 'too_long' } })
    expect(dup).toMatchObject({ ok: false, error: { code: 'invalid_plan_name', rule: 'duplicate' } })
  })

  it('rejects the same Environment for source and target without reading any org (R1.4)', async () => {
    const result = await service.savePlan({ name: 'Same', sourceEnvId, targetEnvId: sourceEnvId, objects: [object('Account', ['Name'])] })
    expect(result).toMatchObject({ ok: false, error: { code: 'same_environment' } })
    expect(gatewayCalls).toEqual([])
  })

  it('rejects a removed or unknown Environment', async () => {
    await storage.environments.remove(targetEnvId)
    const removed = await service.savePlan({ name: 'A', sourceEnvId, targetEnvId })
    const unknown = await service.savePlan({ name: 'B', sourceEnvId, targetEnvId: 'missing' })
    expect(removed).toMatchObject({ ok: false, error: { code: 'environment_unavailable' } })
    expect(unknown).toMatchObject({ ok: false, error: { code: 'environment_unavailable' } })
  })

  it('rejects a filter with a forbidden keyword before reading any org (R2.8)', async () => {
    const result = await service.savePlan({
      name: 'F',
      sourceEnvId,
      targetEnvId,
      objects: [object('Account', ['Name'], { filter: { condition: "Name = 'a' LIMIT 5", limit: null } })],
    })
    expect(result).toMatchObject({ ok: false, error: { code: 'invalid_filter', object: 'Account' } })
    expect(gatewayCalls).toEqual([])
  })

  it('rejects fields and objects missing from the orgs', async () => {
    const field = await service.savePlan({ name: 'F', sourceEnvId, targetEnvId, objects: [object('Account', ['Nope__c'])] })
    const obj = await service.savePlan({ name: 'O', sourceEnvId, targetEnvId, objects: [object('Nope__c', ['Name'])] })
    expect(field).toMatchObject({ ok: false, error: { code: 'unknown_field', object: 'Account', field: 'Nope__c' } })
    expect(obj).toMatchObject({ ok: false, error: { code: 'unknown_object', object: 'Nope__c' } })
  })

  it('rejects upsert on a field that is not an External ID in the target (R2.11)', async () => {
    const result = await service.savePlan({
      name: 'U',
      sourceEnvId,
      targetEnvId,
      objects: [object('Account', ['Name'], { operation: { kind: 'upsert', externalIdField: 'AccountNumber' } })],
    })
    expect(result).toMatchObject({ ok: false, error: { code: 'invalid_operation', rule: 'not_external_id' } })
    const valid = await service.savePlan({
      name: 'U2',
      sourceEnvId,
      targetEnvId,
      objects: [object('Account', ['Name', 'Legacy_Id__c'], { operation: { kind: 'upsert', externalIdField: 'Legacy_Id__c' } })],
    })
    expect(valid.ok).toBe(true)
  })

  it('rejects a blank mask on a field that is required in the target (R5.6)', async () => {
    const result = await service.savePlan({
      name: 'M',
      sourceEnvId,
      targetEnvId,
      objects: [object('Account', ['Name'], { maskingRules: { Name: { kind: 'blank' } } })],
    })
    expect(result).toMatchObject({ ok: false, error: { code: 'invalid_masking_rule', rule: 'not_nillable' } })
  })

  it('fills default Lookup_Rules for External_Lookups and drops rules on In_Plan_Lookups (R4.1, R4.3)', async () => {
    const userId = await sample.userId(TARGET, TARGET)
    const plan = await savedPlan('L', [
      object('Account', ['Name']),
      object('Contact', ['LastName', 'AccountId', 'OwnerId'], { lookupRules: { AccountId: { kind: 'blank' } } }),
    ])
    const contact = plan.objects.find((o) => o.object === 'Contact')!
    expect(contact.lookupRules).toEqual({ OwnerId: { kind: 'fixed', targetId: userId } })
  })

  it('rejects a fixed id that is no record of the referenced object in the target (R4.7)', async () => {
    const badFormat = await service.savePlan({
      name: 'X1',
      sourceEnvId,
      targetEnvId,
      objects: [object('Contact', ['LastName', 'OwnerId'], { lookupRules: { OwnerId: { kind: 'fixed', targetId: 'abc' } } })],
    })
    expect(badFormat).toMatchObject({ ok: false, error: { code: 'invalid_lookup_rule', rule: 'id_format' } })

    const missing = await service.savePlan({
      name: 'X2',
      sourceEnvId,
      targetEnvId,
      objects: [
        object('Contact', ['LastName', 'OwnerId'], { lookupRules: { OwnerId: { kind: 'fixed', targetId: '005000000000999AAA' } } }),
      ],
    })
    expect(missing).toMatchObject({ ok: false, error: { code: 'invalid_lookup_rule', rule: 'not_found', field: 'OwnerId' } })

    const userId = await sample.userId(TARGET, TARGET)
    const found = await service.savePlan({
      name: 'X3',
      sourceEnvId,
      targetEnvId,
      objects: [object('Contact', ['LastName', 'OwnerId'], { lookupRules: { OwnerId: { kind: 'fixed', targetId: userId } } })],
    })
    expect(found.ok).toBe(true)
  })

  it('reads every describe with awaitStale, including the fixed-id check (org-metadata-cache R5.4)', async () => {
    const reads: Array<{ org: string; sobject: string; options: unknown }> = []
    const gateway: DataGateway = Object.assign(Object.create(sample) as DataGateway, {
      describe: (org: string, sobject: string, options?: unknown) => {
        reads.push({ org, sobject, options })
        return sample.describe(org, sobject)
      },
    })
    const svc = createDataMigrationService({ storage: () => storage, gateway: async () => gateway, mode: () => 'sample' })
    const userId = await sample.userId(TARGET, TARGET)
    const saved = await svc.savePlan({
      name: 'Stale',
      sourceEnvId,
      targetEnvId,
      objects: [object('Contact', ['LastName', 'OwnerId'], { lookupRules: { OwnerId: { kind: 'fixed', targetId: userId } } })],
    })
    expect(saved.ok).toBe(true)
    expect(reads.map((r) => `${r.org}:${r.sobject}`)).toEqual(
      expect.arrayContaining([`${SOURCE}:Contact`, `${TARGET}:Contact`, `${TARGET}:User`]),
    )
    for (const read of reads) expect(read.options).toEqual({ awaitStale: true })
  })

  it('rejects a lookup cycle that has no deferrable field and names it (R3.4)', async () => {
    // Make Account.ParentId required, so the self loop cannot be deferred.
    const gateway: DataGateway = Object.assign(Object.create(sample) as DataGateway, {
      describe: async (org: string, sobject: string) => {
        const fields = await sample.describe(org, sobject)
        return sobject === 'Account'
          ? fields.map((f) => (f.name === 'ParentId' ? { ...f, nillable: false } : f))
          : fields
      },
    })
    const strict = createDataMigrationService({ storage: () => storage, gateway: async () => gateway, mode: () => 'sample' })
    const result = await strict.savePlan({ name: 'C', sourceEnvId, targetEnvId, objects: [object('Account', ['Name', 'ParentId'])] })
    expect(result).toMatchObject({ ok: false, error: { code: 'plan_cycle', object: 'Account', field: 'ParentId' } })
  })

  it('updates a plan, and refuses while a run of it is active (R1.8)', async () => {
    const plan = await savedPlan('Seed')
    const renamed = await service.savePlan({ id: plan.id, name: 'Seed 2', sourceEnvId, targetEnvId, objects: plan.objects })
    expect(renamed).toMatchObject({ ok: true, value: { id: plan.id, name: 'Seed 2' } })

    // Keeping its own name is not a duplicate.
    const same = await service.savePlan({ id: plan.id, name: 'seed 2', sourceEnvId, targetEnvId })
    expect(same.ok).toBe(true)

    await startRun(plan.id)
    const locked = await service.savePlan({ id: plan.id, name: 'Seed 3', sourceEnvId, targetEnvId })
    expect(locked).toMatchObject({ ok: false, error: { code: 'plan_locked' } })
  })

  it('returns not_found for an unknown plan id', async () => {
    const result = await service.savePlan({ id: 'missing', name: 'A', sourceEnvId, targetEnvId })
    expect(result).toMatchObject({ ok: false, error: { code: 'not_found' } })
  })
})

describe('listPlans, getPlan, duplicatePlan, deletePlan', () => {
  it('lists plans with labels, object counts, and the latest non-dry run (R1.1)', async () => {
    const plan = await savedPlan('Seed', [object('Account', ['Name']), object('Contact', ['LastName'])])
    const run = await startRun(plan.id)
    await startRun(plan.id, 'dry_run')
    const list = await service.listPlans()
    expect(list).toEqual([
      {
        id: plan.id,
        name: 'Seed',
        sourceEnvId,
        sourceLabel: 'Prod',
        targetEnvId,
        targetLabel: 'Dev',
        objectCount: 2,
        latestRun: { id: run.id, status: 'pending', finishedAt: null },
      },
    ])
  })

  it('hides plans of the other mode', async () => {
    const plan = await savedPlan('Seed')
    const cli = createDataMigrationService({ storage: () => storage, gateway: async () => sample, mode: () => 'cli' })
    expect(await cli.listPlans()).toEqual([])
    expect(await cli.getPlan(plan.id)).toBeNull()
  })

  it('duplicates a plan under a new name with the same contents (R1.6)', async () => {
    const plan = await savedPlan('Seed', [object('Account', ['Name'], { filter: { condition: "Industry = 'Tech'", limit: 10 } })])
    const dup = await service.duplicatePlan(plan.id, 'Seed copy')
    expect(dup.ok).toBe(true)
    if (!dup.ok) return
    expect(dup.value.id).not.toBe(plan.id)
    expect(dup.value).toMatchObject({ name: 'Seed copy', objects: plan.objects, options: plan.options, sourceEnvId, targetEnvId })
    expect(await service.duplicatePlan(plan.id, 'SEED')).toMatchObject({ ok: false, error: { code: 'invalid_plan_name', rule: 'duplicate' } })
  })

  it('deletes a plan and keeps its runs, but not while a run is active (R1.7, R1.8)', async () => {
    const plan = await savedPlan('Seed')
    const run = await startRun(plan.id)
    expect(await service.deletePlan(plan.id)).toMatchObject({ ok: false, error: { code: 'plan_locked' } })

    await storage.migrationRuns.update(run.id, { status: 'succeeded', stage: 'finish' })
    expect(await service.deletePlan(plan.id)).toEqual({ ok: true, value: null })
    expect(await service.getPlan(plan.id)).toBeNull()
    expect(await storage.migrationRuns.get(run.id)).not.toBeNull()
    expect(await service.deletePlan(plan.id)).toMatchObject({ ok: false, error: { code: 'not_found' } })
  })

  it('does not lock a plan for an active Dry_Run', async () => {
    const plan = await savedPlan('Seed')
    await startRun(plan.id, 'dry_run')
    expect(await service.deletePlan(plan.id)).toEqual({ ok: true, value: null })
  })
})

describe('org reads for the plan editor', () => {
  it('offers objects in both orgs and excludes User (R2.1, R2.2)', async () => {
    const result = await service.offeredObjects({ sourceEnvId, targetEnvId })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const names = result.value.map((o) => o.name)
    expect(names).toEqual(expect.arrayContaining(['Account', 'Contact', 'Opportunity', 'Project__c']))
    expect(names).not.toContain('User')

    const plan = await savedPlan('Seed')
    const byPlan = await service.offeredObjects({ planId: plan.id })
    expect(byPlan).toEqual(result)
  })

  it('describes an object with statuses, preselection, External ID choices, defaults, and mask suggestions', async () => {
    const result = await service.describeObject({ sourceEnvId, targetEnvId, object: 'Contact' })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const view = result.value
    expect(view.preselected).not.toContain('Id')
    expect(view.preselected).toEqual(expect.arrayContaining(['LastName', 'Email', 'AccountId']))
    expect(view.fields.find((f) => f.name === 'CreatedDate')?.status).toBe('not_createable')
    expect(view.externalIdFields).toEqual(['Legacy_Id__c'])
    expect(view.defaultLookupRules.AccountId).toEqual({ kind: 'blank' })
    expect(view.defaultLookupRules.OwnerId).toEqual({ kind: 'fixed', targetId: await sample.userId(TARGET, TARGET) })
    // Production to sandbox: email and phone are suggested (R5.8).
    expect(view.suggestedMasks).toMatchObject({ Email: { kind: 'masked_email' }, Phone: { kind: 'scramble' } })
  })

  it('counts the records a filter selects in the source org (R2.9)', async () => {
    const all = await service.checkFilter({ sourceEnvId, object: 'Account', filter: { condition: null, limit: null } })
    expect(all.ok).toBe(true)
    if (!all.ok) return
    expect(all.value.count).toBe(sample.records(SOURCE, 'Account').length)

    gatewayCalls = []
    const bad = await service.checkFilter({ sourceEnvId, object: 'Account', filter: { condition: 'Name = 1; DELETE', limit: null } })
    expect(bad).toMatchObject({ ok: false, error: { code: 'invalid_filter' } })
    expect(gatewayCalls).toEqual([])

    const unknownField = await service.checkFilter({ sourceEnvId, object: 'Account', filter: { condition: "Nope__c = 'x'", limit: null } })
    expect(unknownField).toMatchObject({ ok: false, error: { code: 'cli_error' } })
  })

  it('returns the Load_Order with deferred self-references (R3.3, R3.5)', async () => {
    const plan = await savedPlan('Seed', [
      object('Contact', ['LastName', 'AccountId']),
      object('Account', ['Name', 'ParentId']),
    ])
    const result = await service.loadOrder(plan.id)
    expect(result).toMatchObject({
      ok: true,
      value: {
        order: ['Account', 'Contact'],
        deferred: [{ from: 'Account', field: 'ParentId', to: 'Account', deferrable: true }],
      },
    })
    expect(await service.loadOrder('missing')).toMatchObject({ ok: false, error: { code: 'not_found' } })
  })
})

describe('gatewayFailure', () => {
  it('keeps the CLI error kind so routes can pick 502 or 503', () => {
    const error = new OrgGatewayError({ kind: 'not_installed', name: 'NotFound', message: 'sf missing' })
    expect(gatewayFailure(error)).toMatchObject({ ok: false, error: { code: 'cli_error', cliError: { kind: 'not_installed' } } })
  })
})
