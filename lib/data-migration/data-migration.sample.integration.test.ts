// Sample-mode integration tests for the Data_Migrator (bulk-data-migration
// task 16.1; R3.3, R7.4, R8.5, R8.6, R9.1, R10.6, R11.2, R12.2, R13.9, R15.8,
// R15.18, R16.2, R16.5). Runs with `pnpm test:integration`, outside the
// default `vitest run`.
//
// Everything is real except the Salesforce side: the DataMigrationService,
// the MigrationExecutor, and SQLite storage (a database file at Schema_Migration
// version 7 in a temp Data_Directory) run over SampleDataGateway, which stands
// for the source and target orgs and returns every Bulk API result file in a
// shuffled order. The org list is the one sample mode reports for `sf org list`.
// The executor is ticked directly; one tick drives every stored run or
// comparison to its end.
//
// - A plan of Account (self-referencing ParentId), Contact (masked Email), and
//   Opportunity loads in Load_Order, pairs shuffled results by content, and
//   sets Account.ParentId in a second pass.
// - Injected row failures, then a Retry_Run of only those rows, then a
//   Rollback of the run and its Retry_Run.
// - A second run of the plan skips every migrated record.
// - A restart mid-load: a new executor over the reopened SQLite file continues
//   the Load_Job from its stored id without sending it again.
// - A Data_Comparison followed by copy missing.
// - The startup retention sweep in `startServer`.
import { readdir, readFile, rm, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentBackground } from '@/mcp/background'
import { resetConfigForTests } from '@/lib/config'
import type { LeaseKeeper } from '@/lib/deployments/monitor-lease'
import type { AutoValidateLoop } from '@/lib/pipeline/auto-validate'
import { listAllSampleOrgs, SAMPLE_ORGS } from '@/lib/salesforce/sample-orgs'
import { startServer } from '@/lib/startup'
import { DATABASE_FILE_NAME } from '@/lib/storage'
import { SqliteStorage } from '@/lib/storage/sqlite'
import { appliedVersions, openDatabase } from '@/lib/storage/sqlite/migrate'
import { parseCsv } from './csv'
import { createMigrationExecutor } from './executor'
import type { DataGateway } from './gateway'
import { SAMPLE_INJECTED_ERROR, SampleDataGateway } from './sample-data-gateway'
import { createDataMigrationService, type DataMigrationService } from './service'
import type { DataComparison, MigrationPlan, MigrationRun, PlanObject } from './types'
import { comparisonWorkspace, migrationWorkspace } from './workspace'

const PROD = 'sample-prod@opendeploy.sample'
const DEV = 'sample-dev@opendeploy.sample'
const orgIdOf = (username: string) => SAMPLE_ORGS.find((o) => o.username === username)!.orgId!
const PROD_ORG_ID = orgIdOf(PROD)
const DEV_ORG_ID = orgIdOf(DEV)
const DAY_MS = 24 * 60 * 60 * 1000

const savedEnv = { source: process.env.OPENDEPLOY_ORG_SOURCE, dataDir: process.env.OPENDEPLOY_DATA_DIR }

let dataDir: string
let storage: SqliteStorage
/** Survives a restart: it stands for the two orgs. */
let sample: SampleDataGateway
let gateway: DataGateway
let service: DataMigrationService
let prodEnvId: string
let devEnvId: string
/** Ingest calls in order: `<op>:<object>`. */
let ingests: string[]
/** Uploaded rows and echoed success rows of each ingest job, as JSON strings. */
let jobRows: Map<string, { sobject: string; op: string; uploaded: string[]; echoed: string[] }>
/** Called before each ingest wait. */
let onWaitIngest: (() => void) | null
let executorErrors: string[]

const openStorage = () => new SqliteStorage({ path: path.join(dataDir, DATABASE_FILE_NAME) })

/** The sample gateway, recording ingest jobs and their result rows. */
function recordingGateway(): DataGateway {
  return Object.assign(Object.create(sample) as DataGateway, {
    startIngest: async (input: Parameters<DataGateway['startIngest']>[0]) => {
      ingests.push(`${input.op}:${input.sobject}`)
      const uploaded = parseCsv(await readFile(input.file, 'utf8')).slice(1).map((row) => JSON.stringify(row))
      const started = await sample.startIngest(input)
      jobRows.set(started.jobId, { sobject: input.sobject, op: input.op, uploaded, echoed: [] })
      return started
    },
    waitIngest: async (input: Parameters<DataGateway['waitIngest']>[0]) => {
      onWaitIngest?.()
      return sample.waitIngest(input)
    },
    ingestResults: async (input: Parameters<DataGateway['ingestResults']>[0]) => {
      const files = await sample.ingestResults(input)
      const job = jobRows.get(input.jobId)
      if (job && files.success) {
        job.echoed = parseCsv(await readFile(files.success, 'utf8')).slice(1).map((row) => JSON.stringify(row.slice(2)))
      }
      return files
    },
  })
}

function newService(): DataMigrationService {
  return createDataMigrationService({
    storage: () => storage,
    gateway: async () => gateway,
    mode: () => 'sample',
    orgs: async () => listAllSampleOrgs(),
    dataDir: () => dataDir,
  })
}

function newExecutor(shouldTick: () => boolean = () => true) {
  return createMigrationExecutor({
    storage: () => storage,
    gateway: async () => gateway,
    dataDir: () => dataDir,
    orgs: async () => listAllSampleOrgs(),
    sleep: async () => undefined,
    pollDelayMs: 0,
    shouldTick,
    log: (message, error) => void executorErrors.push(`${message} ${String(error)}`),
  })
}

/** Drives every stored run and comparison with one executor pass. */
async function drive(executor = newExecutor()): Promise<void> {
  await executor.tick()
  await executor.idle()
}

function value<T>(result: { ok: true; value: T } | { ok: false; error: { code?: string; message: string } }): T {
  if (!result.ok) throw new Error(`${result.error.code ?? ''} ${result.error.message}`)
  return result.value
}

async function runOf(run: MigrationRun): Promise<MigrationRun> {
  return (await storage.migrationRuns.get(run.id))!
}

type RunResult = { ok: true; value: MigrationRun } | { ok: false; error: { code?: string; message: string } }

async function execute(start: Promise<RunResult>): Promise<MigrationRun> {
  const run = value(await start)
  await drive()
  return runOf(run)
}

async function idMapOf(object: string): Promise<Map<string, string>> {
  const map = new Map<string, string>()
  const scope = { mode: 'sample' as const, sourceOrgId: PROD_ORG_ID, targetOrgId: DEV_ORG_ID, object }
  for await (const e of storage.idMap.forObject(scope)) map.set(e.sourceId, e.targetId)
  return map
}

const byId = (rows: Record<string, string>[]) => new Map(rows.map((r) => [r.Id, r]))

const planObject = (object: string, fields: string[], extra: Partial<PlanObject> = {}): PlanObject => ({
  object,
  fields,
  filter: { condition: null, limit: null },
  operation: { kind: 'insert' },
  lookupRules: {},
  maskingRules: {},
  ...extra,
})

/** Account with its self-reference, Contact with a masked Email, and Opportunity. */
const FULL_PLAN: PlanObject[] = [
  planObject('Opportunity', ['Name', 'StageName', 'CloseDate', 'Amount', 'AccountId', 'Legacy_Id__c']),
  planObject('Contact', ['FirstName', 'LastName', 'Email', 'AccountId', 'Legacy_Id__c'], { maskingRules: { Email: { kind: 'masked_email' } } }),
  planObject('Account', ['Name', 'AccountNumber', 'Industry', 'ParentId', 'Legacy_Id__c']),
]

async function savePlan(objects: PlanObject[] = FULL_PLAN, name = 'Seed dev'): Promise<MigrationPlan> {
  return value(await service.savePlan({ name, sourceEnvId: prodEnvId, targetEnvId: devEnvId, objects }))
}

/** Every migrated record of the source has a target record with the same values and rewritten lookups. */
async function expectMigrated(): Promise<void> {
  const accounts = await idMapOf('Account')
  const contacts = await idMapOf('Contact')
  const opportunities = await idMapOf('Opportunity')
  const targetAccounts = byId(sample.records(DEV, 'Account'))
  const targetContacts = byId(sample.records(DEV, 'Contact'))
  const targetOpportunities = byId(sample.records(DEV, 'Opportunity'))

  const sourceAccounts = sample.records(PROD, 'Account')
  expect(accounts.size).toBe(sourceAccounts.length)
  for (const src of sourceAccounts) {
    const target = targetAccounts.get(accounts.get(src.Id)!)!
    expect(target).toMatchObject({ Name: src.Name, AccountNumber: src.AccountNumber, Legacy_Id__c: src.Legacy_Id__c })
    // R3.3, R9.1: the deferred self-reference points at the migrated parent.
    expect(target.ParentId).toBe(src.ParentId === '' ? '' : accounts.get(src.ParentId))
  }
  expect(sourceAccounts.filter((a) => a.ParentId !== '').length).toBeGreaterThan(0)

  const sourceContacts = sample.records(PROD, 'Contact')
  expect(contacts.size).toBe(sourceContacts.length)
  for (const src of sourceContacts) {
    const target = targetContacts.get(contacts.get(src.Id)!)!
    // R8.6: paired by content, so each target record carries its own source record's values.
    expect(target).toMatchObject({ FirstName: src.FirstName, LastName: src.LastName, Legacy_Id__c: src.Legacy_Id__c })
    expect(target.Email).toBe(`masked+${src.Id.toLowerCase()}@example.invalid`)
    expect(target.AccountId).toBe(src.AccountId === '' ? '' : accounts.get(src.AccountId))
  }

  const sourceOpportunities = sample.records(PROD, 'Opportunity')
  expect(opportunities.size).toBe(sourceOpportunities.length)
  for (const src of sourceOpportunities) {
    const target = targetOpportunities.get(opportunities.get(src.Id)!)!
    expect(target).toMatchObject({ Name: src.Name, Amount: src.Amount, Legacy_Id__c: src.Legacy_Id__c })
    expect(target.AccountId).toBe(accounts.get(src.AccountId))
  }
}

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), 'od-data-migration-int-'))
  process.env.OPENDEPLOY_ORG_SOURCE = 'sample'
  process.env.OPENDEPLOY_DATA_DIR = dataDir
  resetConfigForTests()
  storage = openStorage()
  sample = new SampleDataGateway()
  ingests = []
  jobRows = new Map()
  onWaitIngest = null
  executorErrors = []
  gateway = recordingGateway()
  service = newService()
  const env = (label: string, username: string, orgType: 'production' | 'sandbox') =>
    storage.environments.create({ label, username, mode: 'sample', alias: null, orgType, instanceUrl: null })
  prodEnvId = (await env('Prod', PROD, 'production')).id
  devEnvId = (await env('Dev', DEV, 'sandbox')).id
})

afterEach(async () => {
  storage.close()
  for (const [key, saved] of [['OPENDEPLOY_ORG_SOURCE', savedEnv.source], ['OPENDEPLOY_DATA_DIR', savedEnv.dataDir]] as const) {
    if (saved === undefined) delete process.env[key]
    else process.env[key] = saved
  }
  resetConfigForTests()
  expect(executorErrors).toEqual([])
  await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

describe('data migration in sample mode (SQLite storage)', () => {
  it('stores everything in a database at Schema_Migration version 7', () => {
    const db = openDatabase(path.join(dataDir, DATABASE_FILE_NAME))
    try {
      expect(appliedVersions(db).at(-1)).toBe(7)
    } finally {
      db.close()
    }
  })

  it('migrates Account, Contact, and Opportunity with a self-referencing ParentId from shuffled results (R3.3, R8.6, R9.1)', async () => {
    const plan = await savePlan()
    const order = value(await service.loadOrder(plan.id))
    expect(order.order[0]).toBe('Account')
    expect(order.deferred).toEqual([expect.objectContaining({ from: 'Account', field: 'ParentId', to: 'Account' })])

    const targetBefore = { Account: sample.records(DEV, 'Account').length, Contact: sample.records(DEV, 'Contact').length }
    const run = await execute(service.startRun(plan.id, {}, 'user'))

    expect(run).toMatchObject({ status: 'succeeded', stage: 'finish', sourceOrgId: PROD_ORG_ID, targetOrgId: DEV_ORG_ID })
    expect(ingests).toEqual(['insert:Account', expect.stringMatching(/^insert:/), expect.stringMatching(/^insert:/), 'update:Account'])
    expect(sample.records(DEV, 'Account')).toHaveLength(targetBefore.Account + sample.records(PROD, 'Account').length)
    expect(sample.records(DEV, 'Contact')).toHaveLength(targetBefore.Contact + sample.records(PROD, 'Contact').length)

    // R17.2: the sample returned every multi-row success file in an order different from the upload.
    const inserts = [...jobRows.values()].filter((j) => j.op === 'insert')
    expect(inserts).toHaveLength(3)
    for (const job of inserts) {
      expect([...job.echoed].sort()).toEqual([...job.uploaded].sort())
      expect(job.echoed).not.toEqual(job.uploaded)
    }

    await expectMigrated()

    const steps = (await service.getRun(run.id))!.steps
    const deferred = steps.find((s) => s.kind === 'deferred_update')!
    const withParent = sample.records(PROD, 'Account').filter((a) => a.ParentId !== '').length
    expect(deferred).toMatchObject({ object: 'Account', status: 'succeeded', counts: expect.objectContaining({ succeeded: withParent }) })
    expect(steps.filter((s) => s.kind === 'load').every((s) => s.status === 'succeeded' && (s.counts.unmapped ?? 0) === 0)).toBe(true)

    // R8.9: Rollback data for every inserted record. R13.8: only Error_Files may stay in the workspace.
    const counts = await storage.runRecords.countForRuns([run.id])
    expect(counts.Account).toEqual({ created: sample.records(PROD, 'Account').length, updated: 0 })
    const left = await readdir(migrationWorkspace(run.id, dataDir).dir).catch(() => [] as string[])
    expect(left.filter((name) => name !== 'errors')).toEqual([])
  })

  it('retries only the failed rows, then rolls back the run and its Retry_Run (R10.6, R12.2)', async () => {
    const plan = await savePlan()
    const failing = new Set(['CON-0002', 'CON-0007', 'CON-0013'])
    sample.injectRowFailures(
      { sobject: 'Contact', op: 'insert', match: (row) => failing.has(row.Legacy_Id__c) },
      { sobject: 'Opportunity', op: 'insert', match: (row) => row.Legacy_Id__c === 'OPP-0004', outcome: 'unprocessed' },
    )
    const before = { Account: sample.records(DEV, 'Account').length, Contact: sample.records(DEV, 'Contact').length, Opportunity: sample.records(DEV, 'Opportunity').length }

    const first = await execute(service.startRun(plan.id, {}, 'user'))
    expect(first.status).toBe('partially_succeeded')
    const steps = await storage.runSteps.list(first.id)
    const contactLoad = steps.find((s) => s.kind === 'load' && s.object === 'Contact')!
    expect(contactLoad.counts).toMatchObject({ failed: 3, succeeded: sample.records(PROD, 'Contact').length - 3 })
    expect(steps.find((s) => s.kind === 'load' && s.object === 'Opportunity')!.counts).toMatchObject({ unprocessed: 1 })

    // R10.2, R5.10: the Error_File names the source ids, and holds masked values only.
    const file = value(await service.errorFile(first.id, contactLoad.id))
    const errorCsv = await readFile(file.path, 'utf8')
    const failedSources = sample.records(PROD, 'Contact').filter((c) => failing.has(c.Legacy_Id__c))
    for (const src of failedSources) {
      expect(errorCsv).toContain(src.Id)
      expect(errorCsv).not.toContain(src.Email)
    }
    expect(errorCsv).toContain(SAMPLE_INJECTED_ERROR)
    expect((await idMapOf('Contact')).size).toBe(sample.records(PROD, 'Contact').length - 3)

    // R10.6: the Retry_Run loads only those rows, with lookups rewritten from the ID_Map.
    sample.clearInjectedFailures()
    ingests = []
    const retry = await execute(service.retry(first.id))
    expect(retry).toMatchObject({ kind: 'retry', parentRunId: first.id, status: 'succeeded' })
    expect(ingests.sort()).toEqual(['insert:Contact', 'insert:Opportunity'])
    const retried = [...jobRows.values()].filter((j) => j.op === 'insert').slice(-2)
    expect(retried.map((j) => [j.sobject, j.uploaded.length]).sort()).toEqual([['Contact', 3], ['Opportunity', 1]])
    await expectMigrated()

    // R12.1, R12.2: the Rollback deletes the inserts of both runs in reverse Load_Order.
    const preview = value(await service.rollbackPreview(first.id))
    expect(preview.runIds.sort()).toEqual([first.id, retry.id].sort())
    expect(preview.objects.at(-1)?.object).toBe('Account')
    expect(Object.fromEntries(preview.objects.map((o) => [o.object, o.inserted]))).toEqual({
      Account: sample.records(PROD, 'Account').length,
      Contact: sample.records(PROD, 'Contact').length,
      Opportunity: sample.records(PROD, 'Opportunity').length,
    })
    ingests = []
    const rollback = await execute(service.rollback(first.id))
    expect(rollback).toMatchObject({ kind: 'rollback', status: 'succeeded' })
    expect(ingests.at(-1)).toBe('delete:Account')
    expect(ingests.every((i) => i.startsWith('delete:'))).toBe(true)
    expect(sample.records(DEV, 'Account')).toHaveLength(before.Account)
    expect(sample.records(DEV, 'Contact')).toHaveLength(before.Contact)
    expect(sample.records(DEV, 'Opportunity')).toHaveLength(before.Opportunity)
    // R12.5: the ID_Map entries are marked rolled back, so none is active.
    for (const object of ['Account', 'Contact', 'Opportunity']) expect((await idMapOf(object)).size).toBe(0)
  })

  it('skips every migrated record on a second run of the plan (R11.2, R11.4)', async () => {
    const plan = await savePlan()
    expect(plan.options.skipMigrated).toBe(true)
    const first = await execute(service.startRun(plan.id, {}, 'user'))
    expect(first.status).toBe('succeeded')
    const mapped = { Account: await idMapOf('Account'), Contact: await idMapOf('Contact') }
    const after = { Account: sample.records(DEV, 'Account').length, Contact: sample.records(DEV, 'Contact').length }
    ingests = []

    const second = await execute(service.startRun(plan.id, {}, 'user'))
    expect(second.status).toBe('succeeded')
    const loads = (await storage.runSteps.list(second.id)).filter((s) => s.kind === 'load')
    for (const step of loads) {
      expect(step.counts.skipped, step.object).toBe(sample.records(PROD, step.object).length)
    }
    expect(ingests.filter((i) => i.startsWith('insert:'))).toEqual([])
    expect(sample.records(DEV, 'Account')).toHaveLength(after.Account)
    expect(sample.records(DEV, 'Contact')).toHaveLength(after.Contact)
    expect(await idMapOf('Account')).toEqual(mapped.Account)
    expect(await idMapOf('Contact')).toEqual(mapped.Contact)
  })

  it('continues a Load_Job from its stored id after a restart mid-load (R8.5)', async () => {
    const plan = await savePlan()
    const run = value(await service.startRun(plan.id, {}, 'user'))
    const targetAccounts = sample.records(DEV, 'Account').length
    // Every job needs a second wait; the process loses the Monitor_Lease during the first wait of the first Load_Job.
    sample.setWaitsBeforeDone(1)
    let owner = true
    onWaitIngest = () => void (owner = false)
    await drive(newExecutor(() => owner))

    const stopped = await runOf(run)
    expect(stopped).toMatchObject({ status: 'running', stage: 'load' })
    expect(ingests).toEqual(['insert:Account'])
    const loadStep = (await storage.runSteps.list(run.id)).find((s) => s.kind === 'load' && s.object === 'Account')!
    expect(loadStep.jobs).toEqual([expect.objectContaining({ op: 'insert', state: 'running' })])

    // Restart: SQLite is reopened from the file; a new service and executor run over it.
    storage.close()
    storage = openStorage()
    service = newService()
    onWaitIngest = null
    ingests = []
    sample.setWaitsBeforeDone(0)
    await drive()

    const done = await runOf(run)
    expect(done.status).toBe('succeeded')
    // The Account insert is not sent again, so no record is inserted twice.
    expect(ingests).not.toContain('insert:Account')
    expect(ingests.at(-1)).toBe('update:Account')
    expect(sample.records(DEV, 'Account')).toHaveLength(targetAccounts + sample.records(PROD, 'Account').length)
    const resumed = (await storage.runSteps.get(loadStep.id))!
    expect(resumed.jobs).toEqual([{ ...loadStep.jobs[0], state: 'done' }])
    await expectMigrated()
  })

  it('compares the orgs, then copies the records only in the source with lookups to matched parents (R15.8, R16.2, R16.3, R16.5)', async () => {
    const upsert = { kind: 'upsert', externalIdField: 'Legacy_Id__c' } as const
    const plan = await savePlan([
      planObject('Account', ['Name', 'Industry', 'Legacy_Id__c'], { operation: upsert }),
      planObject('Contact', ['FirstName', 'LastName', 'Email', 'AccountId', 'Legacy_Id__c'], {
        operation: upsert,
        maskingRules: { Email: { kind: 'masked_email' } },
      }),
    ])

    const compare = async (): Promise<DataComparison> => {
      const started = value(await service.startComparison({ planId: plan.id }, 'user'))
      await drive()
      return (await storage.dataComparisons.get(started.id))!
    }
    const sourceAccounts = sample.records(PROD, 'Account')
    const sourceContacts = sample.records(PROD, 'Contact')
    const devAccounts = sample.records(DEV, 'Account')
    const devContacts = sample.records(DEV, 'Contact')
    const inDev = (rows: Record<string, string>[]) => new Set(rows.map((r) => r.Legacy_Id__c))
    const missingAccounts = sourceAccounts.filter((a) => !inDev(devAccounts).has(a.Legacy_Id__c))
    const missingContacts = sourceContacts.filter((c) => !inDev(devContacts).has(c.Legacy_Id__c))
    expect(missingAccounts.length).toBeGreaterThan(0)

    const comparison = await compare()
    expect(comparison.status).toBe('succeeded')
    // R15.8: every key in exactly one category.
    for (const [object, source, target] of [['Account', sourceAccounts, devAccounts], ['Contact', sourceContacts, devContacts]] as const) {
      const c = comparison.counts![object]
      const keys = new Set([...source, ...target].map((r) => r.Legacy_Id__c))
      expect(c.only_in_source + c.only_in_target + c.identical + c.different + c.duplicate_key, object).toBe(keys.size)
    }
    expect(comparison.counts!.Account.only_in_source).toBe(missingAccounts.length)
    expect(comparison.counts!.Contact.only_in_source).toBe(missingContacts.length)

    ingests = []
    const copy = await execute(service.copyMissing(comparison.id))
    expect(copy).toMatchObject({ kind: 'copy_missing', comparisonId: comparison.id, status: 'succeeded' })
    expect(sample.records(DEV, 'Account')).toHaveLength(devAccounts.length + missingAccounts.length)
    expect(sample.records(DEV, 'Contact')).toHaveLength(devContacts.length + missingContacts.length)

    // R16.3: a copied contact whose account already existed in the target points at that matched account;
    // one whose account was copied too points at the copy (R16.2). R16.5: the plan's masking applied.
    const accounts = await idMapOf('Account')
    const contacts = await idMapOf('Contact')
    const devAccountByKey = new Map(devAccounts.map((a) => [a.Legacy_Id__c, a.Id]))
    const copiedTargets = byId(sample.records(DEV, 'Contact'))
    let toMatched = 0
    for (const src of missingContacts) {
      const target = copiedTargets.get(contacts.get(src.Id)!)!
      expect(target.Email).toBe(`masked+${src.Id.toLowerCase()}@example.invalid`)
      if (src.AccountId === '') continue
      const parentKey = sourceAccounts.find((a) => a.Id === src.AccountId)!.Legacy_Id__c
      const matched = devAccountByKey.get(parentKey)
      if (matched) toMatched++
      expect(target.AccountId).toBe(matched ?? accounts.get(src.AccountId))
    }
    expect(toMatched).toBeGreaterThan(0)

    const again = await compare()
    expect(again.counts!.Account.only_in_source).toBe(0)
    expect(again.counts!.Contact.only_in_source).toBe(0)
  })
})

describe('startup retention sweep (R13.9, R15.18)', () => {
  const fakeLease: LeaseKeeper = {
    ownerId: 'fake',
    isOwner: true,
    start: async () => undefined,
    release: async () => undefined,
    whileOwner: () => () => undefined,
  }

  async function startAt(now: number, warnings: string[]) {
    return startServer({
      openStorage: () => storage,
      now: () => now,
      warn: (message, error) => void warnings.push(`${message} ${String(error ?? '')}`),
      seedSample: async () => null,
      pruneWorktrees: async () => undefined,
      resumePromotions: async () => undefined,
      startLease: async () => fakeLease,
      startBackground: async () => ({}) as AgentBackground,
      startAutoValidate: () => ({}) as AutoValidateLoop,
    })
  }

  it('keeps recent Error_Files, Rollback data, and comparisons, and deletes them once their retention ends', async () => {
    const plan = await savePlan([planObject('Account', ['Name', 'Legacy_Id__c'])])
    sample.injectRowFailures({ sobject: 'Account', op: 'insert', match: (row) => row.Legacy_Id__c === 'ACC-0001' })
    const run = await execute(service.startRun(plan.id, {}, 'user'))
    expect(run.status).toBe('partially_succeeded')
    const step = (await storage.runSteps.list(run.id)).find((s) => s.kind === 'load')!
    const errorFile = value(await service.errorFile(run.id, step.id)).path
    const comparison = value(
      await service.startComparison(
        { sourceEnvId: prodEnvId, targetEnvId: devEnvId, object: { object: 'Account', matchKey: { kind: 'external_id', field: 'Legacy_Id__c' } } },
        'user',
      ),
    )
    await drive()
    expect((await storage.dataComparisons.get(comparison.id))?.status).toBe('succeeded')
    const inserted = sample.records(PROD, 'Account').length - 1
    const warnings: string[] = []

    // A day later nothing has expired.
    const early = await startAt(Date.now() + DAY_MS, warnings)
    expect(early.migrationSweep).toMatchObject({
      removedErrorFiles: [],
      removedComparisonWorkspaces: [],
      runRecordsDeleted: 0,
      comparisonsDeleted: 0,
    })
    expect(value(await service.errorFile(run.id, step.id)).path).toBe(errorFile)
    expect((await storage.runRecords.countForRuns([run.id])).Account).toEqual({ created: inserted, updated: 0 })
    expect((await service.getComparison(comparison.id))?.differences?.items.length).toBeGreaterThan(0)

    // 31 days later: Error_Files and Rollback data (30 days) and comparison results (7 days) are gone.
    const late = await startAt(Date.now() + 31 * DAY_MS, warnings)
    expect(warnings).toEqual([])
    expect(late.migrationSweep).toMatchObject({
      removedErrorFiles: [errorFile],
      removedComparisonWorkspaces: [comparison.id],
      runRecordsDeleted: inserted,
      comparisonsDeleted: 1,
    })
    expect(late.migrationSweep?.removedMigrationWorkspaces).toContain(run.id)
    expect(await service.errorFile(run.id, step.id)).toMatchObject({ ok: false })
    expect(await storage.runRecords.countForRuns([run.id])).toEqual({})
    await expect(readdir(comparisonWorkspace(comparison.id, dataDir).dir)).rejects.toMatchObject({ code: 'ENOENT' })
    // The comparison row goes too: no copy missing run references it.
    expect(await storage.dataComparisons.get(comparison.id)).toBeNull()
    expect(await service.getComparison(comparison.id)).toBeNull()
  })
})
