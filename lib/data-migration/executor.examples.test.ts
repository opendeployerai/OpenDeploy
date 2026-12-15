// Executor example tests with a fake gateway (bulk-data-migration task 9.6).
// The fake gateway is SampleDataGateway with wrapped methods that record
// calls, fail jobs, request cancel, or lose the lease at chosen points. Runs
// use MemoryStorage and a real ScratchIndex in a temporary Data_Directory.
// Row failures that do not stop later objects (R10.4) and cancel before the
// first Load_Job are covered in executor.stages.test.ts.
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MemoryStorage } from '../storage/memory'
import { openScratchIndex } from '../storage/sqlite/scratch-index'
import { createMigrationExecutor, type MigrationExecutorDeps } from './executor'
import type { DataGateway } from './gateway'
import { CANCELED_STEP_MESSAGE, NOT_RUN_MESSAGE, ROLLBACK_EXPIRED_MESSAGE } from './run-stages'
import { SampleDataGateway } from './sample-data-gateway'
import type { MigrationPlan, MigrationRun, PlanObject, RunKind, RunStage } from './types'
import { RUN_RETENTION_MS } from './workspace'

const SOURCE = 'sample-prod@opendeploy.sample'
const TARGET = 'sample-dev@opendeploy.sample'
const SOURCE_ORG_ID = '00D000000000001AAA'
const TARGET_ORG_ID = '00D000000000002AAA'
const DAY_MS = 24 * 60 * 60 * 1000

let dir: string
let sample: SampleDataGateway
let storage: MemoryStorage
/** Gateway calls in order: `export-start:<object>`, `export-done:<object>`, `ingest:<op>:<object>`. */
let events: string[]

type Hooks = {
  /** Runs before each export wait; may throw to fail the job. */
  onWaitExport?: (object: string) => void | Promise<void>
  /** Runs before each ingest wait. */
  onWaitIngest?: (op: string, object: string) => void | Promise<void>
}

const object = (name: string, fields: string[]): PlanObject => ({
  object: name,
  fields,
  filter: { condition: null, limit: null },
  operation: { kind: 'insert' },
  lookupRules: {},
  maskingRules: {},
})

const ACCOUNT_CONTACT = [object('Contact', ['LastName', 'AccountId']), object('Account', ['Name', 'ParentId'])]

/** The sample gateway, recording calls and running `hooks` before waits. */
function gateway(hooks: Hooks = {}): DataGateway {
  const exportObject = new Map<string, string>()
  const ingestObject = new Map<string, string>()
  return Object.assign(Object.create(sample) as DataGateway, {
    startExport: async (input: Parameters<DataGateway['startExport']>[0]) => {
      const name = /\bFROM\s+(\w+)/i.exec(input.query)![1]
      events.push(`export-start:${name}`)
      const started = await sample.startExport(input)
      exportObject.set(started.jobId, name)
      return started
    },
    waitExport: async (input: { org: string; jobId: string }) => {
      const name = exportObject.get(input.jobId) ?? '?'
      await hooks.onWaitExport?.(name)
      const outcome = await sample.waitExport(input)
      if (outcome.done) events.push(`export-done:${name}`)
      return outcome
    },
    startIngest: async (input: Parameters<DataGateway['startIngest']>[0]) => {
      events.push(`ingest:${input.op}:${input.sobject}`)
      const started = await sample.startIngest(input)
      ingestObject.set(started.jobId, input.sobject)
      return started
    },
    waitIngest: async (input: Parameters<DataGateway['waitIngest']>[0]) => {
      await hooks.onWaitIngest?.(input.op, ingestObject.get(input.jobId) ?? '?')
      return sample.waitIngest(input)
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

async function setup(objects: PlanObject[] = ACCOUNT_CONTACT, skipMigrated = true): Promise<MigrationPlan> {
  const env = (label: string, username: string, orgType: 'production' | 'sandbox') =>
    storage.environments.create({ label, username, mode: 'sample', alias: null, orgType, instanceUrl: null })
  const source = (await env('Prod', SOURCE, 'production')).id
  const target = (await env('Dev', TARGET, 'sandbox')).id
  return storage.migrationPlans.create({ mode: 'sample', name: 'P', sourceEnvId: source, targetEnvId: target, objects, options: { skipMigrated } })
}

async function start(
  plan: MigrationPlan,
  kind: RunKind = 'run',
  extra: { parentRunId?: string; onlySourceIds?: Record<string, string[]> } = {},
): Promise<MigrationRun> {
  const created = await storage.migrationRuns.create({
    mode: 'sample',
    planId: plan.id,
    kind,
    planSnapshot: plan,
    sourceEnvId: plan.sourceEnvId,
    targetEnvId: plan.targetEnvId,
    sourceOrgId: SOURCE_ORG_ID,
    targetOrgId: TARGET_ORG_ID,
    actor: 'user',
    ...extra,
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

/** Records every stage the run is stored with, in order. */
function recordStages(runId: string, initial: RunStage): RunStage[] {
  const stages: RunStage[] = [initial]
  const runs = storage.migrationRuns
  const update = runs.update.bind(runs)
  runs.update = async (id, patch) => {
    if (id === runId && patch.stage !== undefined && patch.stage !== stages.at(-1)) stages.push(patch.stage)
    return update(id, patch)
  }
  return stages
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'migration-examples-'))
  sample = new SampleDataGateway()
  storage = new MemoryStorage()
  events = []
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

describe('stage order', () => {
  it('goes through the stages of a run and finishes every export before the first Load_Job (R7.2, R8.3)', async () => {
    const run = await start(await setup())
    const stages = recordStages(run.id, run.stage)
    const done = await execute(run)

    expect(done.status).toBe('succeeded')
    expect(stages).toEqual(['prepare', 'export', 'load', 'deferred', 'finish'])
    const ingests = events.filter((e) => e.startsWith('ingest:'))
    expect(ingests).toEqual(['ingest:insert:Account', 'ingest:insert:Contact', 'ingest:update:Account'])
    const firstIngest = events.indexOf(ingests[0])
    expect(events.slice(0, firstIngest).filter((e) => e.startsWith('export-done:')).sort()).toEqual(['export-done:Account', 'export-done:Contact'])
  })

  it('goes through the stages of a Dry_Run and a Rollback', async () => {
    const plan = await setup()
    const dry = await start(plan, 'dry_run')
    const dryStages = recordStages(dry.id, dry.stage)
    expect((await execute(dry)).status).toBe('succeeded')
    expect(dryStages).toEqual(['prepare', 'export', 'transform-only', 'finish'])

    const first = await execute(await start(plan))
    const rollback = await start(plan, 'rollback', { parentRunId: first.id })
    const rollbackStages = recordStages(rollback.id, rollback.stage)
    expect((await execute(rollback)).status).toBe('succeeded')
    expect(rollbackStages).toEqual(['prepare', 'delete', 'finish'])
  })
})

describe('export failure', () => {
  it('fails the export step with the CLI message and starts no Load_Job (R7.3)', async () => {
    const gw = gateway({
      onWaitExport: (name) => {
        if (name === 'Contact') throw new Error('INVALID_FIELD: No such column on entity Contact')
      },
    })
    const run = await execute(await start(await setup()), executor(gw))

    expect(run.status).toBe('failed')
    expect(events.some((e) => e.startsWith('ingest:'))).toBe(false)
    const steps = await storage.runSteps.list(run.id)
    expect(steps.find((s) => s.kind === 'export' && s.object === 'Contact')).toMatchObject({
      status: 'failed',
      errorMessage: 'INVALID_FIELD: No such column on entity Contact',
    })
    const later = steps.filter((s) => s.kind !== 'export')
    expect(later.length).toBeGreaterThan(0)
    expect(later.every((s) => s.status === 'skipped' && s.errorMessage === NOT_RUN_MESSAGE)).toBe(true)
    expect((await idMapOf('Account')).size).toBe(0)
  })
})

describe('cancel', () => {
  it('records the results of the running Load_Job and starts no further one (R10.7)', async () => {
    const plan = await setup()
    const run = await start(plan)
    const gw = gateway({
      onWaitIngest: async () => {
        await storage.migrationRuns.update(run.id, { cancelRequested: true })
      },
    })
    const done = await execute(run, executor(gw))

    expect(done.status).toBe('canceled')
    expect(events.filter((e) => e.startsWith('ingest:'))).toEqual(['ingest:insert:Account'])
    const steps = await storage.runSteps.list(run.id)
    const accounts = sample.records(SOURCE, 'Account').length
    expect(steps.find((s) => s.kind === 'load' && s.object === 'Account')).toMatchObject({ status: 'succeeded', counts: expect.objectContaining({ succeeded: accounts }) })
    expect((await idMapOf('Account')).size).toBe(accounts)
    const notRun = steps.filter((s) => s.object === 'Contact' && s.kind === 'load').concat(steps.filter((s) => s.kind === 'deferred_update'))
    expect(notRun.every((s) => s.status === 'skipped' && s.errorMessage === CANCELED_STEP_MESSAGE)).toBe(true)
  })
})

describe('restart', () => {
  it('continues an export from the stored job id after the lease is lost mid-export (R7.4)', async () => {
    const run = await start(await setup())
    sample.setWaitsBeforeDone(1)
    let owner = true
    const first = executor(gateway({ onWaitExport: () => void (owner = false) }), { shouldTick: () => owner, maxConcurrentExports: 1 })
    const stopped = await execute(run, first)

    expect(stopped.status).toBe('running')
    expect(stopped.stage).toBe('export')
    expect(events).toEqual(['export-start:Account'])
    const before = (await storage.runSteps.list(run.id)).find((s) => s.kind === 'export' && s.object === 'Account')!
    expect(before.jobs).toEqual([expect.objectContaining({ state: 'running' })])

    events = []
    sample.setWaitsBeforeDone(0)
    const done = await execute(run, executor(gateway()))
    expect(done.status).toBe('succeeded')
    // Only the Contact export starts again; the Account export is waited on by its stored id.
    expect(events.filter((e) => e.startsWith('export-start:'))).toEqual(['export-start:Contact'])
    const after = (await storage.runSteps.list(run.id)).find((s) => s.id === before.id)!
    expect(after.jobs).toEqual([{ ...before.jobs[0], state: 'done' }])
    expect((await idMapOf('Account')).size).toBe(sample.records(SOURCE, 'Account').length)
  })

  it('continues tracking a Load_Job from the stored job id after the lease is lost mid-load (R8.5)', async () => {
    const run = await start(await setup())
    const targetAccounts = sample.records(TARGET, 'Account').length
    // Every job needs a second wait; the lease is lost during the first wait of the Account insert.
    sample.setWaitsBeforeDone(1)
    let owner = true
    const first = executor(gateway({ onWaitIngest: () => void (owner = false) }), { shouldTick: () => owner })
    const stopped = await execute(run, first)

    expect(stopped.status).toBe('running')
    expect(stopped.stage).toBe('load')
    expect(events.filter((e) => e.startsWith('ingest:'))).toEqual(['ingest:insert:Account'])

    events = []
    sample.setWaitsBeforeDone(0)
    const done = await execute(run, executor(gateway()))
    expect(done.status).toBe('succeeded')
    // The Account insert is not sent again, so no record is inserted twice.
    expect(events.filter((e) => e.startsWith('ingest:'))).toEqual(['ingest:insert:Contact', 'ingest:update:Account'])
    const accounts = sample.records(SOURCE, 'Account').length
    expect(sample.records(TARGET, 'Account')).toHaveLength(targetAccounts + accounts)
    expect((await idMapOf('Account')).size).toBe(accounts)
    expect((await idMapOf('Contact')).size).toBe(sample.records(SOURCE, 'Contact').length)
  })
})

describe('expired rollback', () => {
  it('refuses a Rollback once the run finished more than 30 days ago (R12.7)', async () => {
    const plan = await setup()
    const first = await execute(await start(plan))
    expect(first.finishedAt).not.toBeNull()
    const targetAccounts = sample.records(TARGET, 'Account').length
    events = []

    const now = () => new Date(Date.parse(first.finishedAt!) + RUN_RETENTION_MS + DAY_MS)
    const rollback = await execute(await start(plan, 'rollback', { parentRunId: first.id }), executor(gateway(), { now }))

    expect(RUN_RETENTION_MS).toBe(30 * DAY_MS)
    expect(rollback.status).toBe('failed')
    expect(rollback.errorMessage).toBe(ROLLBACK_EXPIRED_MESSAGE)
    expect(events).toEqual([])
    expect(await storage.runSteps.list(rollback.id)).toEqual([])
    expect(sample.records(TARGET, 'Account')).toHaveLength(targetAccounts)
    expect((await idMapOf('Account')).size).toBe(sample.records(SOURCE, 'Account').length)
  })
})

describe('copy missing records', () => {
  it('rewrites a copied lookup to the matched target record with skip migrated off (R16.2, R16.3)', async () => {
    const plan = await setup(ACCOUNT_CONTACT, false)
    const contact = sample.records(SOURCE, 'Contact').find((c) => c.AccountId !== '')!
    const matched = sample.records(TARGET, 'Account')[0]
    expect(matched).toBeDefined()
    // What startCopyMissing writes for a matched pair before the copy starts.
    await storage.idMap.putMany([
      { mode: 'sample', sourceOrgId: SOURCE_ORG_ID, targetOrgId: TARGET_ORG_ID, object: 'Account', sourceId: contact.AccountId, targetId: matched.Id, runId: null, origin: 'comparison' },
    ])
    const targetAccounts = sample.records(TARGET, 'Account').length

    const run = await execute(await start(plan, 'copy_missing', { onlySourceIds: { Contact: [contact.Id] } }))

    expect(run.status).toBe('succeeded')
    expect(sample.records(TARGET, 'Account')).toHaveLength(targetAccounts)
    const copied = (await idMapOf('Contact')).get(contact.Id)!
    expect(sample.records(TARGET, 'Contact').find((c) => c.Id === copied)).toMatchObject({ LastName: contact.LastName, AccountId: matched.Id })
  })
})
