// Migration_Run stage tests (bulk-data-migration task 9.2). They drive the
// MigrationExecutor against SampleDataGateway, MemoryStorage, and a real
// ScratchIndex file in a temporary Data_Directory.
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MemoryStorage } from '../storage/memory'
import { openScratchIndex } from '../storage/sqlite/scratch-index'
import { parseCsv } from './csv'
import { createMigrationExecutor, type MigrationExecutorDeps } from './executor'
import type { DataGateway } from './gateway'
import { CANCELED_STEP_MESSAGE, ERROR_OUTCOME_COLUMN, ERROR_SOURCE_ID_COLUMN, SOURCE_LOOKUP_PREFIX } from './run-stages'
import { SampleDataGateway } from './sample-data-gateway'
import type { MigrationRun, PlanObject } from './types'
import { migrationWorkspace } from './workspace'

const SOURCE = 'sample-prod@opendeploy.sample'
const TARGET = 'sample-dev@opendeploy.sample'
const SOURCE_ORG_ID = '00D000000000001AAA'
const TARGET_ORG_ID = '00D000000000002AAA'

let dir: string
let sample: SampleDataGateway
let storage: MemoryStorage
let ingestCalls: number

const object = (name: string, fields: string[]): PlanObject => ({
  object: name,
  fields,
  filter: { condition: null, limit: null },
  operation: { kind: 'insert' },
  lookupRules: {},
  maskingRules: {},
})

const PLAN_OBJECTS = [object('Contact', ['LastName', 'AccountId']), object('Account', ['Name', 'ParentId'])]

/** The sample gateway, counting ingest starts and running `onWaitExport` before each export wait. */
function gateway(onWaitExport?: () => Promise<void>): DataGateway {
  return Object.assign(Object.create(sample) as DataGateway, {
    startIngest: (input: Parameters<DataGateway['startIngest']>[0]) => {
      ingestCalls++
      return sample.startIngest(input)
    },
    waitExport: async (input: { org: string; jobId: string }) => {
      await onWaitExport?.()
      return sample.waitExport(input)
    },
  })
}

function executor(gw: DataGateway = gateway(), extra: MigrationExecutorDeps = {}) {
  return createMigrationExecutor({
    storage: () => storage,
    gateway: async () => gw,
    dataDir: () => dir,
    openScratchIndex,
    random: () => 0.5,
    sleep: async () => undefined,
    pollDelayMs: 0,
    log: (message, error) => {
      throw new Error(`${message} ${String(error)}`)
    },
    ...extra,
  })
}

async function setup(objects: PlanObject[] = PLAN_OBJECTS) {
  const env = (label: string, username: string, orgType: 'production' | 'sandbox') =>
    storage.environments.create({ label, username, mode: 'sample', alias: null, orgType, instanceUrl: null })
  const source = (await env('Prod', SOURCE, 'production')).id
  const target = (await env('Dev', TARGET, 'sandbox')).id
  return storage.migrationPlans.create({ mode: 'sample', name: 'P', sourceEnvId: source, targetEnvId: target, objects, options: { skipMigrated: true } })
}

async function startRun(plan: Awaited<ReturnType<typeof setup>>): Promise<MigrationRun> {
  const created = await storage.migrationRuns.create({
    mode: 'sample',
    planId: plan.id,
    kind: 'run',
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

async function execute(run: MigrationRun, ex = executor()): Promise<MigrationRun> {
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

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'migration-stages-'))
  sample = new SampleDataGateway()
  storage = new MemoryStorage()
  ingestCalls = 0
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

describe('Migration_Run stages', () => {
  it('reads the describes of the prepare stage from the orgs, not stored copies (org-metadata-cache R5.1)', async () => {
    const reads: Array<{ org: string; sobject: string; options: unknown }> = []
    const gw = Object.assign(gateway(), {
      describe: (org: string, sobject: string, options?: unknown) => {
        reads.push({ org, sobject, options })
        return sample.describe(org, sobject)
      },
    })
    const run = await execute(await startRun(await setup()), executor(gw))
    expect(run.status).toBe('succeeded')
    expect(reads.map((r) => `${r.org}:${r.sobject}`)).toEqual(
      expect.arrayContaining([`${SOURCE}:Contact`, `${TARGET}:Contact`, `${SOURCE}:Account`, `${TARGET}:Account`]),
    )
    for (const read of reads) expect(read.options).toEqual({ refresh: true })
  })

  it('exports, loads in Load_Order, sets Deferred_Lookups, and keeps only errors/ at the end', async () => {
    const run = await execute(await startRun(await setup()))

    expect(run.status).toBe('succeeded')
    expect(run.stage).toBe('finish')
    const steps = await storage.runSteps.list(run.id)
    // Account loads first: Contact.AccountId references it (R8.3).
    expect(steps.map((s) => `${s.kind}:${s.object}:${s.status}`)).toEqual([
      'export:Account:succeeded',
      'export:Contact:succeeded',
      'load:Account:succeeded',
      'load:Contact:succeeded',
      'deferred_update:Account:succeeded',
    ])

    const sourceAccounts = sample.records(SOURCE, 'Account')
    const sourceContacts = sample.records(SOURCE, 'Contact')
    const accounts = await idMapOf('Account')
    const contacts = await idMapOf('Contact')
    expect(accounts.size).toBe(sourceAccounts.length)
    expect(contacts.size).toBe(sourceContacts.length)
    expect(run.totals).toMatchObject({ exported: sourceAccounts.length + sourceContacts.length, failed: 0, unmapped: 0 })

    // In_Plan_Lookups point at the new parents (R3.6), and the self-reference is set in the second pass (R9.1).
    const target = (o: string) => new Map(sample.records(TARGET, o).map((r) => [r.Id, r]))
    const targetAccounts = target('Account')
    const targetContacts = target('Contact')
    for (const c of sourceContacts) {
      const loaded = targetContacts.get(contacts.get(c.Id)!)!
      expect(loaded.LastName).toBe(c.LastName)
      expect(loaded.AccountId).toBe(c.AccountId === '' ? '' : accounts.get(c.AccountId))
    }
    const children = sourceAccounts.filter((a) => a.ParentId !== '')
    expect(children.length).toBeGreaterThan(0)
    for (const a of children) expect(targetAccounts.get(accounts.get(a.Id)!)!.ParentId).toBe(accounts.get(a.ParentId))
    const deferred = steps.find((s) => s.kind === 'deferred_update')!
    expect(deferred.counts).toMatchObject({ succeeded: children.length, failed: 0 })

    // Rollback data records sf__Created for every loaded record (R8.9).
    const records = []
    for await (const r of storage.runRecords.forRuns([run.id])) records.push(r)
    expect(records).toHaveLength(accounts.size + contacts.size)
    expect(records.every((r) => r.created)).toBe(true)

    // Exported, transformed, pending, and result files are gone (R13.8).
    const left = await readdir(migrationWorkspace(run.id, dir).dir)
    expect(left.filter((name) => name !== 'errors')).toEqual([])
  })

  it('writes an Error_File with source ids and src: columns, and loads later objects after row failures', async () => {
    sample.injectRowFailures({ sobject: 'Account', op: 'insert', match: (row) => row.Name === 'Globex' })
    const run = await execute(await startRun(await setup()))

    expect(run.status).toBe('partially_succeeded')
    const steps = await storage.runSteps.list(run.id)
    const accountLoad = steps.find((s) => s.kind === 'load' && s.object === 'Account')!
    const contactLoad = steps.find((s) => s.kind === 'load' && s.object === 'Contact')!
    expect(accountLoad.counts).toMatchObject({ failed: 1, succeeded: sample.records(SOURCE, 'Account').length - 1 })
    // Contacts of the failed account load with a blank (nillable) AccountId (R3.7, R10.4).
    expect(contactLoad.status).toBe('succeeded')
    expect(contactLoad.counts.succeeded).toBe(sample.records(SOURCE, 'Contact').length)

    const [header, ...rows] = parseCsv(await readFile(path.join(migrationWorkspace(run.id, dir).dir, accountLoad.errorFile!), 'utf8'))
    expect(header).toEqual([ERROR_SOURCE_ID_COLUMN, ERROR_OUTCOME_COLUMN, 'od:error', 'Name', 'ParentId', `${SOURCE_LOOKUP_PREFIX}ParentId`])
    const globex = sample.records(SOURCE, 'Account').find((a) => a.Name === 'Globex')!
    expect(rows).toHaveLength(1)
    expect(rows[0].slice(0, 2)).toEqual([globex.Id, 'failed'])
    expect(rows[0][3]).toBe('Globex')
  })

  it('skips records with a valid ID_Map entry on a second run', async () => {
    const plan = await setup()
    const first = await execute(await startRun(plan))
    expect(first.status).toBe('succeeded')
    const before = sample.records(TARGET, 'Account').length

    const second = await execute(await startRun(plan))
    expect(second.status).toBe('succeeded')
    const steps = await storage.runSteps.list(second.id)
    expect(steps.find((s) => s.kind === 'load' && s.object === 'Account')!.counts.skipped).toBe(sample.records(SOURCE, 'Account').length)
    expect(steps.find((s) => s.kind === 'load' && s.object === 'Contact')!.counts.skipped).toBe(sample.records(SOURCE, 'Contact').length)
    expect(sample.records(TARGET, 'Account')).toHaveLength(before)
  })

  it('starts no Load_Job after cancel and sets the run to canceled', async () => {
    const plan = await setup()
    const run = await startRun(plan)
    const gw = gateway(async () => {
      await storage.migrationRuns.update(run.id, { cancelRequested: true })
    })
    const done = await execute(run, executor(gw))

    expect(done.status).toBe('canceled')
    expect(ingestCalls).toBe(0)
    const loads = (await storage.runSteps.list(run.id)).filter((s) => s.kind === 'load')
    expect(loads.every((s) => s.status === 'skipped' && s.errorMessage === CANCELED_STEP_MESSAGE)).toBe(true)
  })

  it('fails the run when a row is larger than a Load_Job file may hold', async () => {
    const run = await execute(await startRun(await setup()), executor(gateway(), { maxChunkBytes: 20 }))

    expect(run.status).toBe('failed')
    expect(ingestCalls).toBe(0)
    const steps = await storage.runSteps.list(run.id)
    const accountLoad = steps.find((s) => s.kind === 'load' && s.object === 'Account')!
    expect(accountLoad.status).toBe('failed')
    expect(accountLoad.errorMessage).toMatch(/more than the 20 bytes/)
    expect(steps.find((s) => s.kind === 'load' && s.object === 'Contact')!.status).toBe('skipped')
  })

  it('fails the run in prepare, without steps, when the plan cannot run', async () => {
    const run = await execute(await startRun(await setup([])))
    expect(run.status).toBe('failed')
    expect(run.errorMessage).toMatch(/no objects/)
    expect(await storage.runSteps.list(run.id)).toEqual([])
  })
})
