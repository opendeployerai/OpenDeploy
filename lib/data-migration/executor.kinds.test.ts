// Dry_Run, Retry_Run, and Rollback stage tests (bulk-data-migration task 9.4).
// They drive the MigrationExecutor against SampleDataGateway, MemoryStorage,
// and a real ScratchIndex file in a temporary Data_Directory.
import { access, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MemoryStorage } from '../storage/memory'
import { openScratchIndex } from '../storage/sqlite/scratch-index'
import { parseCsv } from './csv'
import { createMigrationExecutor } from './executor'
import type { DataGateway } from './gateway'
import { ERROR_OUTCOME_COLUMN, ERROR_SOURCE_ID_COLUMN } from './run-stages'
import { SampleDataGateway } from './sample-data-gateway'
import type { MigrationPlan, MigrationRun, PlanObject, RunKind } from './types'
import { migrationWorkspace } from './workspace'

const SOURCE = 'sample-prod@opendeploy.sample'
const TARGET = 'sample-dev@opendeploy.sample'
const SOURCE_ORG_ID = '00D000000000001AAA'
const TARGET_ORG_ID = '00D000000000002AAA'

let dir: string
let sample: SampleDataGateway
let storage: MemoryStorage
let ingestOps: string[]

const object = (name: string, fields: string[], extra: Partial<PlanObject> = {}): PlanObject => ({
  object: name,
  fields,
  filter: { condition: null, limit: null },
  operation: { kind: 'insert' },
  lookupRules: {},
  maskingRules: {},
  ...extra,
})

const ACCOUNT_CONTACT = [object('Contact', ['LastName', 'AccountId']), object('Account', ['Name', 'ParentId'])]

/** The sample gateway, recording the operation of every ingest start. */
function gateway(): DataGateway {
  return Object.assign(Object.create(sample) as DataGateway, {
    startIngest: (input: Parameters<DataGateway['startIngest']>[0]) => {
      ingestOps.push(input.op)
      return sample.startIngest(input)
    },
  })
}

function executor() {
  return createMigrationExecutor({
    storage: () => storage,
    gateway: async () => gateway(),
    dataDir: () => dir,
    openScratchIndex,
    random: () => 0.5,
    sleep: async () => undefined,
    pollDelayMs: 0,
    log: (message, error) => {
      throw new Error(`${message} ${String(error)}`)
    },
  })
}

async function setup(objects: PlanObject[], skipMigrated = true): Promise<MigrationPlan> {
  const env = (label: string, username: string, orgType: 'production' | 'sandbox') =>
    storage.environments.create({ label, username, mode: 'sample', alias: null, orgType, instanceUrl: null })
  const source = (await env('Prod', SOURCE, 'production')).id
  const target = (await env('Dev', TARGET, 'sandbox')).id
  return storage.migrationPlans.create({ mode: 'sample', name: 'P', sourceEnvId: source, targetEnvId: target, objects, options: { skipMigrated } })
}

async function start(plan: MigrationPlan, kind: RunKind, parentRunId: string | null = null): Promise<MigrationRun> {
  const created = await storage.migrationRuns.create({
    mode: 'sample',
    planId: plan.id,
    kind,
    parentRunId,
    planSnapshot: plan,
    sourceEnvId: plan.sourceEnvId,
    targetEnvId: plan.targetEnvId,
    sourceOrgId: SOURCE_ORG_ID,
    targetOrgId: TARGET_ORG_ID,
    actor: 'user',
  })
  if (!created.ok) throw new Error('run refused')
  return created.run
}

async function execute(run: MigrationRun): Promise<MigrationRun> {
  const ex = executor()
  await ex.tick()
  await ex.idle()
  return (await storage.migrationRuns.get(run.id))!
}

async function idMapOf(objectName: string): Promise<Map<string, string>> {
  const map = new Map<string, string>()
  const scope = { mode: 'sample' as const, sourceOrgId: SOURCE_ORG_ID, targetOrgId: TARGET_ORG_ID, object: objectName }
  for await (const e of storage.idMap.forObject(scope)) map.set(e.sourceId, e.targetId)
  return map
}

const exists = (p: string) =>
  access(p).then(
    () => true,
    () => false,
  )

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'migration-kinds-'))
  sample = new SampleDataGateway()
  storage = new MemoryStorage()
  ingestOps = []
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

describe('Dry_Run', () => {
  it('exports and transforms without any Load_Job, reports per object, and deletes its workspace', async () => {
    const plan = await setup([
      object('Contact', ['LastName', 'AccountId', 'OwnerId'], {
        lookupRules: { OwnerId: { kind: 'match', matchField: 'Username', fallback: 'fail' } },
      }),
      object('Account', ['Name', 'ParentId', 'Tier__c']),
      // Account__c is a required master-detail: it only resolves if rows that would load are mapped.
      object('Project__c', ['Name', 'Account__c']),
    ])
    const targetBefore = sample.records(TARGET, 'Account').length
    const run = await execute(await start(plan, 'dry_run'))

    expect(run.status).toBe('succeeded')
    expect(ingestOps).toEqual([]) // R6.1, R6.6
    expect(sample.records(TARGET, 'Account')).toHaveLength(targetBefore)
    expect((await idMapOf('Account')).size).toBe(0)
    expect(await exists(migrationWorkspace(run.id, dir).dir)).toBe(false) // R6.5

    const report = run.totals!.dryRun!
    const byObject = new Map(report.objects.map((o) => [o.object, o]))
    const accounts = sample.records(SOURCE, 'Account').length
    const contacts = sample.records(SOURCE, 'Contact')
    const projects = sample.records(SOURCE, 'Project__c').length

    expect(byObject.get('Account')).toMatchObject({ exported: accounts, wouldLoad: accounts, wouldFail: 0, loadJobs: 1, deferredFields: ['ParentId'] })
    expect(byObject.get('Account')!.excludedFields).toEqual([expect.objectContaining({ field: 'Tier__c', status: 'source_only' })])
    expect(byObject.get('Project__c')).toMatchObject({ exported: projects, wouldLoad: projects, wouldFail: 0 })

    // Usernames differ between the orgs, so every owned Contact fails its match-by-field rule (R4.6, R6.2).
    const owned = contacts.filter((c) => c.OwnerId !== '').length
    expect(owned).toBeGreaterThan(0)
    expect(byObject.get('Contact')).toMatchObject({ exported: contacts.length, wouldFail: owned, lookupFailed: owned, lookupBlanked: 0 })
    expect(report.totalRows).toBe(accounts + projects + contacts.length - owned)
    // The sample data is small, so each object with rows to load needs one Load_Job (R6.3).
    expect(report.loadJobs).toBe(report.objects.filter((o) => o.wouldLoad > 0).length)
    expect(report.problems).toContainEqual(expect.objectContaining({ object: 'Contact', field: 'OwnerId', rows: owned, blocking: false }))
    expect(report.problems.some((p) => p.blocking)).toBe(false)
  })

  it('lists a blocking problem and checks the other objects when an object cannot be loaded', async () => {
    const plan = await setup([object('Account', ['Name']), object('Contact', ['CreatedDate'])])
    const run = await execute(await start(plan, 'dry_run'))

    expect(run.status).toBe('failed')
    expect(ingestOps).toEqual([])
    const report = run.totals!.dryRun!
    expect(report.objects.find((o) => o.object === 'Account')!.wouldLoad).toBe(sample.records(SOURCE, 'Account').length)
    expect(report.problems).toContainEqual(expect.objectContaining({ object: 'Contact', blocking: true, message: expect.stringMatching(/no fields of Contact/) }))
  })
})

describe('Retry_Run', () => {
  it('loads only the failed rows from the Error_Files and rewrites their lookups from the ID_Map', async () => {
    // Skip is off: the Retry_Run must seed the ID_Map anyway to resolve lookups to records the first run loaded.
    const plan = await setup(ACCOUNT_CONTACT, false)
    const sourceAccounts = sample.records(SOURCE, 'Account')
    const child = sourceAccounts.find((a) => a.ParentId !== '')!
    const contact = sample.records(SOURCE, 'Contact').find((c) => c.AccountId !== '' && c.AccountId !== child.Id)!
    sample.injectRowFailures(
      { sobject: 'Account', op: 'insert', match: (row) => row.Name === child.Name, times: 1 },
      { sobject: 'Contact', op: 'insert', match: (row) => row.LastName === contact.LastName, times: 1 },
    )
    const first = await execute(await start(plan, 'run'))
    expect(first.status).toBe('partially_succeeded')
    expect((await idMapOf('Account')).has(child.Id)).toBe(false)
    expect((await idMapOf('Contact')).has(contact.Id)).toBe(false)
    const targetAccounts = sample.records(TARGET, 'Account').length

    ingestOps = []
    const retry = await execute(await start(plan, 'retry', first.id))
    expect(retry.status).toBe('succeeded')
    const steps = await storage.runSteps.list(retry.id)
    expect(steps.map((s) => `${s.kind}:${s.object}`)).toEqual([
      'export:Account',
      'export:Contact',
      'load:Account',
      'load:Contact',
      'deferred_update:Account',
      // Other Contacts the first run loaded reference the failed Account; the retry fills their AccountId (task 18.4).
      'deferred_update:Contact',
    ])
    expect(steps.find((s) => s.kind === 'load' && s.object === 'Account')!.counts).toMatchObject({ succeeded: 1, failed: 0 })
    expect(steps.find((s) => s.kind === 'load' && s.object === 'Contact')!.counts).toMatchObject({ succeeded: 1, failed: 0 })
    expect(sample.records(TARGET, 'Account')).toHaveLength(targetAccounts + 1)

    const accounts = await idMapOf('Account')
    const contacts = await idMapOf('Contact')
    const target = (o: string, id: string) => sample.records(TARGET, o).find((r) => r.Id === id)!
    expect(target('Account', accounts.get(child.Id)!).ParentId).toBe(accounts.get(child.ParentId))
    expect(target('Contact', contacts.get(contact.Id)!).AccountId).toBe(accounts.get(contact.AccountId))
  })

  it('fails when the parent run has nothing to retry', async () => {
    const plan = await setup(ACCOUNT_CONTACT)
    const first = await execute(await start(plan, 'run'))
    expect(first.status).toBe('succeeded')
    const retry = await execute(await start(plan, 'retry', first.id))
    expect(retry.status).toBe('failed')
    expect(retry.errorMessage).toMatch(/no failed or unprocessed rows/)
  })
})

describe('Rollback', () => {
  it('deletes inserted records in reverse Load_Order, keeps failures active, and counts already deleted records', async () => {
    const plan = await setup(ACCOUNT_CONTACT)
    const before = { accounts: sample.records(TARGET, 'Account').length, contacts: sample.records(TARGET, 'Contact').length }
    const run = await execute(await start(plan, 'run'))
    expect(run.status).toBe('succeeded')
    const accounts = await idMapOf('Account')
    const [keptSource, keptTarget] = [...accounts][0]
    sample.injectRowFailures({ sobject: 'Account', op: 'delete', match: (row) => row.Id === keptTarget, times: 1 })

    const rollback = await execute(await start(plan, 'rollback', run.id))
    expect(rollback.status).toBe('partially_succeeded')
    expect(ingestOps.filter((op) => op === 'delete')).toHaveLength(2)
    const steps = await storage.runSteps.list(rollback.id)
    expect(steps.map((s) => `${s.kind}:${s.object}:${s.status}`)).toEqual(['delete:Contact:succeeded', 'delete:Account:succeeded'])
    expect(steps[1].counts).toMatchObject({ succeeded: accounts.size - 1, failed: 1, updated: 0 })
    expect(sample.records(TARGET, 'Contact')).toHaveLength(before.contacts)
    expect(sample.records(TARGET, 'Account')).toHaveLength(before.accounts + 1)

    // R12.5, R12.6: only the record that failed keeps an active ID_Map entry, and it is in the Error_File.
    expect([...(await idMapOf('Account'))]).toEqual([[keptSource, keptTarget]])
    expect((await idMapOf('Contact')).size).toBe(0)
    const [header, ...rows] = parseCsv(await readFile(path.join(migrationWorkspace(rollback.id, dir).dir, steps[1].errorFile!), 'utf8'))
    expect(header).toEqual([ERROR_SOURCE_ID_COLUMN, ERROR_OUTCOME_COLUMN, 'od:error', 'Id'])
    expect(rows).toEqual([[keptSource, 'failed', expect.any(String), keptTarget]])

    // A second Rollback deletes the rest; records already gone count as already deleted (R12.4).
    const again = await execute(await start(plan, 'rollback', run.id))
    expect(again.status).toBe('succeeded')
    const againSteps = await storage.runSteps.list(again.id)
    expect(againSteps[1].counts).toMatchObject({ succeeded: 1, alreadyDeleted: accounts.size - 1, failed: 0 })
    expect(againSteps[0].counts.alreadyDeleted).toBe(sample.records(SOURCE, 'Contact').length)
    expect(sample.records(TARGET, 'Account')).toHaveLength(before.accounts)
    expect((await idMapOf('Account')).size).toBe(0)
  })
})
