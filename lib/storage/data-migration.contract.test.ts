// Shared contract suite for the data migration namespaces (bulk-data-migration
// spec, migration 7).
//
// Every case runs against MemoryStorage and against SqliteStorage on a
// temporary database file through agent-contract-harness.ts, with a clock that
// only moves when a case advances it. Mode isolation is covered separately by
// the Property 27 test.
//
// Requirements 1.3, 1.5, 1.7, 11.1, 12.5, 13.5.

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { IdMapEntry, MigrationPlan, MigrationRun, RunRecord } from '../data-migration/types'
import { AGENT_BACKEND_NAMES, openAgentBackend, type AgentBackend, type ContractClock } from './agent-contract-harness'
import { MIGRATION_PAGE_SIZE } from './data-migration-rules'
import { StorageConstraintError, StorageNotFoundError } from './errors'
import type {
  IdMapPut,
  IdMapScope,
  NewDataComparison,
  NewEnvironment,
  NewMigrationPlan,
  NewMigrationRun,
  Storage,
} from './types'

function envInput(label: string): NewEnvironment {
  return {
    label,
    username: `${label.toLowerCase()}@example.com`,
    mode: 'cli',
    alias: label.toLowerCase(),
    orgType: 'sandbox',
    instanceUrl: `https://${label.toLowerCase()}.my.salesforce.com`,
  }
}

async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = []
  for await (const item of items) out.push(item)
  return out
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error('expected the call to be refused')
    },
    (error: unknown) => error,
  )
}

async function expectConstraint(promise: Promise<unknown>, constraint: string): Promise<void> {
  const error = await rejection(promise)
  expect(error).toBeInstanceOf(StorageConstraintError)
  expect((error as StorageConstraintError).constraint).toBe(constraint)
}

async function expectNotFound(promise: Promise<unknown>): Promise<void> {
  expect(await rejection(promise)).toBeInstanceOf(StorageNotFoundError)
}

describe.each(AGENT_BACKEND_NAMES)('%s data migration storage contract', (name) => {
  let backend: AgentBackend
  let storage: Storage
  let clock: ContractClock
  let source: string
  let target: string
  let other: string

  beforeEach(async () => {
    backend = openAgentBackend(name)
    storage = backend.storage
    clock = backend.clock
    source = (await storage.environments.create(envInput('Dev'))).id
    target = (await storage.environments.create(envInput('QA'))).id
    other = (await storage.environments.create(envInput('UAT'))).id
  })

  afterEach(() => backend.dispose())

  function planInput(overrides: Partial<NewMigrationPlan> = {}): NewMigrationPlan {
    return {
      mode: 'cli',
      name: 'Accounts',
      sourceEnvId: source,
      targetEnvId: target,
      objects: [],
      options: { skipMigrated: true },
      ...overrides,
    }
  }

  function runInput(plan: MigrationPlan, overrides: Partial<NewMigrationRun> = {}): NewMigrationRun {
    return {
      mode: plan.mode,
      planId: plan.id,
      kind: 'run',
      planSnapshot: plan,
      sourceEnvId: plan.sourceEnvId,
      targetEnvId: plan.targetEnvId,
      sourceOrgId: '00D000000000001AAA',
      targetOrgId: '00D000000000002AAA',
      actor: 'user',
      ...overrides,
    }
  }

  async function createRun(plan: MigrationPlan, overrides: Partial<NewMigrationRun> = {}): Promise<MigrationRun> {
    const result = await storage.migrationRuns.create(runInput(plan, overrides))
    if (!result.ok) throw new Error(`run refused: ${result.runningId}`)
    return result.run
  }

  function comparisonInput(overrides: Partial<NewDataComparison> = {}): NewDataComparison {
    return {
      mode: 'cli',
      planId: null,
      sourceEnvId: source,
      targetEnvId: target,
      spec: { objects: [] },
      actor: 'user',
      ...overrides,
    }
  }

  // --- Plans (R1.3, R1.5, R1.7) ------------------------------------------------

  describe('migrationPlans', () => {
    it('stores the trimmed name and lists live plans by name ignoring case', async () => {
      const b = await storage.migrationPlans.create(planInput({ name: '  beta  ' }))
      clock.advance(1000)
      const a = await storage.migrationPlans.create(planInput({ name: 'Alpha' }))
      expect(b).toMatchObject({ name: 'beta', mode: 'cli', createdAt: b.updatedAt })
      expect(await storage.migrationPlans.get(b.id)).toEqual(b)
      expect((await storage.migrationPlans.list('cli')).map((p) => p.id)).toEqual([a.id, b.id])
      expect(await storage.migrationPlans.list('sample')).toEqual([])
    })

    it('refuses a name another live plan of the mode has, ignoring case', async () => {
      const first = await storage.migrationPlans.create(planInput({ name: 'Accounts' }))
      await expectConstraint(storage.migrationPlans.create(planInput({ name: 'ACCOUNTS ' })), 'migration_plan_name_taken')

      const second = await storage.migrationPlans.create(planInput({ name: 'Contacts' }))
      await expectConstraint(storage.migrationPlans.update(second.id, { name: 'accounts' }), 'migration_plan_name_taken')

      // Renaming a plan to a case variant of its own name is allowed.
      clock.advance(1000)
      const renamed = await storage.migrationPlans.update(first.id, { name: 'ACCOUNTS' })
      expect(renamed).toMatchObject({ name: 'ACCOUNTS', createdAt: first.createdAt, updatedAt: clock.iso() })
    })

    it('refuses the same environment and an unknown environment', async () => {
      await expectConstraint(
        storage.migrationPlans.create(planInput({ targetEnvId: source })),
        'migration_plan_same_environment',
      )
      await expectConstraint(storage.migrationPlans.create(planInput({ targetEnvId: 'env-missing' })), 'environment_unknown')
      const plan = await storage.migrationPlans.create(planInput())
      await expectConstraint(
        storage.migrationPlans.update(plan.id, { sourceEnvId: target }),
        'migration_plan_same_environment',
      )
      await expectConstraint(storage.migrationPlans.update(plan.id, { targetEnvId: 'env-missing' }), 'environment_unknown')
      expect(await storage.migrationPlans.get(plan.id)).toEqual(plan)
    })

    it('soft delete hides the plan, frees its name, and keeps its runs', async () => {
      const plan = await storage.migrationPlans.create(planInput())
      const run = await createRun(plan)
      await storage.migrationPlans.delete(plan.id)
      await storage.migrationPlans.delete(plan.id)
      await storage.migrationPlans.delete('missing')

      expect(await storage.migrationPlans.get(plan.id)).toBeNull()
      expect(await storage.migrationPlans.list('cli')).toEqual([])
      await expectNotFound(storage.migrationPlans.update(plan.id, { name: 'Again' }))
      expect(await storage.migrationRuns.get(run.id)).toEqual(run)
      expect((await storage.migrationRuns.listForPlan(plan.id)).map((r) => r.id)).toEqual([run.id])

      const reused = await storage.migrationPlans.create(planInput({ name: 'accounts' }))
      expect(reused.id).not.toBe(plan.id)
    })
  })

  // --- Runs (R13.5) --------------------------------------------------------------

  describe('migrationRuns', () => {
    it('creates a pending run and refuses another active non-dry run on the target', async () => {
      const plan = await storage.migrationPlans.create(planInput())
      const run = await createRun(plan)
      expect(run).toMatchObject({
        status: 'pending',
        stage: 'prepare',
        cancelRequested: false,
        parentRunId: null,
        comparisonId: null,
        onlySourceIds: null,
        totals: null,
        errorMessage: null,
        startedAt: clock.iso(),
        finishedAt: null,
      })

      expect(await storage.migrationRuns.create(runInput(plan, { kind: 'retry', parentRunId: run.id }))).toEqual({
        ok: false,
        reason: 'target_busy',
        runningId: run.id,
      })

      // Dry runs neither block nor are blocked; another target is free.
      const dry = await createRun(plan, { kind: 'dry_run' })
      const elsewhere = await createRun(plan, { targetEnvId: other })
      expect(dry.kind).toBe('dry_run')
      expect(elsewhere.targetEnvId).toBe(other)

      await storage.migrationRuns.update(run.id, { status: 'running' })
      expect(await storage.migrationRuns.create(runInput(plan))).toEqual({
        ok: false,
        reason: 'target_busy',
        runningId: run.id,
      })

      await storage.migrationRuns.update(run.id, { status: 'succeeded' })
      expect((await storage.migrationRuns.create(runInput(plan))).ok).toBe(true)
    })

    it('a pending dry run does not hold the target', async () => {
      const plan = await storage.migrationPlans.create(planInput())
      await createRun(plan, { kind: 'dry_run' })
      expect((await storage.migrationRuns.create(runInput(plan))).ok).toBe(true)
    })

    it('refuses a missing plan, parent run, or comparison', async () => {
      const plan = await storage.migrationPlans.create(planInput())
      await expectNotFound(storage.migrationRuns.create(runInput(plan, { planId: 'missing' })))
      await expectNotFound(storage.migrationRuns.create(runInput(plan, { parentRunId: 'missing' })))
      await expectNotFound(storage.migrationRuns.create(runInput(plan, { comparisonId: 'missing' })))
      await expectNotFound(storage.migrationRuns.update('missing', { status: 'running' }))
    })

    it('sets finishedAt on a final status and never lets a final run become active again', async () => {
      const plan = await storage.migrationPlans.create(planInput())
      const run = await createRun(plan)
      clock.advance(1000)
      const running = await storage.migrationRuns.update(run.id, { status: 'running', stage: 'load' })
      expect(running).toMatchObject({ status: 'running', stage: 'load', finishedAt: null })

      clock.advance(1000)
      const finishedAt = clock.iso()
      const failed = await storage.migrationRuns.update(run.id, { status: 'failed', errorMessage: 'boom' })
      expect(failed).toMatchObject({ status: 'failed', errorMessage: 'boom', finishedAt })

      for (const status of ['pending', 'running'] as const) {
        await expectConstraint(storage.migrationRuns.update(run.id, { status }), 'migration_value_invalid')
      }

      // A final status changing to another final status keeps finishedAt.
      clock.advance(1000)
      const canceled = await storage.migrationRuns.update(run.id, { status: 'canceled', cancelRequested: true })
      expect(canceled).toMatchObject({ status: 'canceled', cancelRequested: true, finishedAt })
      expect(await storage.migrationRuns.get(run.id)).toEqual(canceled)
    })

    it('lists runs of a plan newest first, children oldest first, and active runs oldest first', async () => {
      const plan = await storage.migrationPlans.create(planInput())
      const first = await createRun(plan)
      await storage.migrationRuns.update(first.id, { status: 'partially_succeeded' })
      clock.advance(1000)
      const retry = await createRun(plan, { kind: 'retry', parentRunId: first.id, onlySourceIds: { Account: ['001a'] } })
      clock.advance(1000)
      const dry = await createRun(plan, { kind: 'dry_run' })

      expect(retry.onlySourceIds).toEqual({ Account: ['001a'] })
      expect((await storage.migrationRuns.listForPlan(plan.id)).map((r) => r.id)).toEqual([dry.id, retry.id, first.id])
      expect((await storage.migrationRuns.listForPlan(plan.id, 2)).map((r) => r.id)).toEqual([dry.id, retry.id])
      expect((await storage.migrationRuns.listChildren(first.id)).map((r) => r.id)).toEqual([retry.id])
      expect((await storage.migrationRuns.listActive()).map((r) => r.id)).toEqual([retry.id, dry.id])
      expect((await storage.migrationRuns.listActive('cli')).map((r) => r.id)).toEqual([retry.id, dry.id])
      expect(await storage.migrationRuns.listActive('sample')).toEqual([])
    })
  })

  // --- Steps -----------------------------------------------------------------------

  describe('runSteps', () => {
    it('creates steps with defaults, lists them by seq, and updates one', async () => {
      const plan = await storage.migrationPlans.create(planInput())
      const run = await createRun(plan)
      const created = await storage.runSteps.createMany(run.id, [
        { seq: 1, object: 'Contact', kind: 'load' },
        { seq: 0, object: 'Account', kind: 'export', status: 'running', jobs: [], counts: {} },
      ])
      expect(created.map((s) => s.seq)).toEqual([1, 0])
      expect(created[0]).toMatchObject({
        runId: run.id,
        object: 'Contact',
        kind: 'load',
        status: 'pending',
        jobs: [],
        counts: {},
        errorMessage: null,
        errorFile: null,
      })
      expect((await storage.runSteps.list(run.id)).map((s) => s.object)).toEqual(['Account', 'Contact'])

      const updated = await storage.runSteps.update(created[0]!.id, {
        status: 'failed',
        errorMessage: 'bad row',
        errorFile: 'errors/Contact.csv',
      })
      expect(updated).toMatchObject({ status: 'failed', errorMessage: 'bad row', errorFile: 'errors/Contact.csv' })
      expect(await storage.runSteps.get(created[0]!.id)).toEqual(updated)
      expect(await storage.runSteps.get('missing')).toBeNull()
      await expectNotFound(storage.runSteps.update('missing', { status: 'running' }))
    })

    it('refuses a bad or repeated seq and writes nothing from a refused batch', async () => {
      const plan = await storage.migrationPlans.create(planInput())
      const run = await createRun(plan)
      await storage.runSteps.createMany(run.id, [{ seq: 0, object: 'Account', kind: 'export' }])

      await expectConstraint(
        storage.runSteps.createMany(run.id, [
          { seq: 1, object: 'Contact', kind: 'export' },
          { seq: 1, object: 'Case', kind: 'export' },
        ]),
        'migration_value_invalid',
      )
      await expectConstraint(
        storage.runSteps.createMany(run.id, [
          { seq: 2, object: 'Contact', kind: 'export' },
          { seq: 0, object: 'Case', kind: 'export' },
        ]),
        'migration_value_invalid',
      )
      await expectConstraint(
        storage.runSteps.createMany(run.id, [{ seq: -1, object: 'Contact', kind: 'export' }]),
        'migration_value_invalid',
      )
      await expectConstraint(
        storage.runSteps.createMany(run.id, [{ seq: 1.5, object: 'Contact', kind: 'export' }]),
        'migration_value_invalid',
      )
      await expectNotFound(storage.runSteps.createMany('missing', [{ seq: 0, object: 'Account', kind: 'export' }]))
      expect((await storage.runSteps.list(run.id)).map((s) => s.seq)).toEqual([0])

      // The same seq in another run is fine.
      const dry = await createRun(plan, { kind: 'dry_run' })
      expect(await storage.runSteps.createMany(dry.id, [{ seq: 0, object: 'Account', kind: 'export' }])).toHaveLength(1)
    })
  })

  // --- ID_Map (R11.1, R12.5) ---------------------------------------------------------

  describe('idMap', () => {
    let runA: MigrationRun
    let runB: MigrationRun
    const scope: IdMapScope = {
      mode: 'cli',
      sourceOrgId: '00D000000000001AAA',
      targetOrgId: '00D000000000002AAA',
      object: 'Account',
    }

    beforeEach(async () => {
      const plan = await storage.migrationPlans.create(planInput())
      runA = await createRun(plan, { kind: 'dry_run' })
      runB = await createRun(plan, { kind: 'dry_run' })
    })

    function put(sourceId: string, targetId: string, overrides: Partial<IdMapPut> = {}): IdMapPut {
      return { ...scope, sourceId, targetId, runId: runA.id, origin: 'run', ...overrides }
    }

    it('reads entries back in the order of the requested source ids, skipping missing ones', async () => {
      await storage.idMap.putMany([put('001b', '001B'), put('001a', '001A'), put('001c', '001C')])
      const found = await storage.idMap.getMany(scope, ['001c', 'missing', '001a'])
      expect([...found.keys()]).toEqual(['001c', '001a'])
      expect(found.get('001c')).toEqual<IdMapEntry>({
        ...scope,
        sourceId: '001c',
        targetId: '001C',
        runId: runA.id,
        origin: 'run',
        createdAt: clock.iso(),
        rolledBackAt: null,
      })
      expect(await storage.idMap.getMany({ ...scope, object: 'Contact' }, ['001a'])).toEqual(new Map())
      expect(await storage.idMap.count(scope)).toBe(3)
      await storage.idMap.putMany([])
    })

    it('a newer write replaces targetId, runId, origin, and createdAt and clears rolledBackAt', async () => {
      await storage.idMap.putMany([put('001a', '001A'), put('001b', '001B')])
      const rolledBackAt = clock.iso()
      expect(await storage.idMap.markRolledBack(scope, ['001A', 'unknown'], rolledBackAt)).toBe(1)
      expect(await storage.idMap.markRolledBack(scope, ['001A'], rolledBackAt)).toBe(0)
      expect([...(await storage.idMap.getMany(scope, ['001a', '001b'])).keys()]).toEqual(['001b'])
      expect(await storage.idMap.count(scope)).toBe(1)

      clock.advance(5000)
      await storage.idMap.putMany([
        put('001a', '001X', { runId: runB.id }),
        put('001b', '001Y', { runId: null, origin: 'comparison' }),
      ])
      const found = await storage.idMap.getMany(scope, ['001a', '001b'])
      expect(found.get('001a')).toMatchObject({
        targetId: '001X',
        runId: runB.id,
        origin: 'run',
        createdAt: clock.iso(),
        rolledBackAt: null,
      })
      expect(found.get('001b')).toMatchObject({
        targetId: '001Y',
        runId: null,
        origin: 'comparison',
        createdAt: clock.iso(),
        rolledBackAt: null,
      })
      expect(await storage.idMap.count(scope)).toBe(2)
    })

    it('has a run id exactly when the origin is a run, and writes nothing from a refused batch', async () => {
      await expectConstraint(storage.idMap.putMany([put('001a', '001A', { runId: null })]), 'migration_value_invalid')
      await expectConstraint(
        storage.idMap.putMany([put('001b', '001B'), put('001a', '001A', { origin: 'comparison' })]),
        'migration_value_invalid',
      )
      expect(await storage.idMap.count(scope)).toBe(0)
    })

    it('markRolledBack matches any source org of the target org and object', async () => {
      const otherSource = { ...scope, sourceOrgId: '00D000000000009AAA' }
      await storage.idMap.putMany([put('001a', '001A'), { ...put('001z', '001A'), ...otherSource }])
      await storage.idMap.putMany([{ ...put('003a', '001A'), object: 'Contact' }])
      const targetScope = { mode: scope.mode, targetOrgId: scope.targetOrgId, object: scope.object }
      expect(await storage.idMap.markRolledBack(targetScope, ['001A'], clock.iso())).toBe(2)
      expect(await storage.idMap.count(otherSource)).toBe(0)
      expect(await storage.idMap.count({ ...scope, object: 'Contact' })).toBe(1)
    })

    it('forObject streams active entries by source id across pages', async () => {
      const total = MIGRATION_PAGE_SIZE * 2 + 37
      const ids = Array.from({ length: total }, (_, i) => `a${String((i * 7919) % total).padStart(5, '0')}`)
      await storage.idMap.putMany(ids.map((id) => put(id, `T${id}`)))
      await storage.idMap.putMany([{ ...put('a00001', 'other'), object: 'Contact' }])
      await storage.idMap.markRolledBack(scope, ['Ta00003'], clock.iso())

      const streamed = await collect(storage.idMap.forObject(scope))
      const expected = [...ids].sort().filter((id) => id !== 'a00003')
      expect(streamed.map((e) => e.sourceId)).toEqual(expected)
      expect(streamed.every((e) => e.targetId === `T${e.sourceId}` && e.rolledBackAt === null)).toBe(true)
      expect(await storage.idMap.count(scope)).toBe(expected.length)
    })
  })

  // --- Rollback data (R12.5) -----------------------------------------------------------

  describe('runRecords', () => {
    let plan: MigrationPlan
    let runA: MigrationRun
    let runB: MigrationRun

    beforeEach(async () => {
      plan = await storage.migrationPlans.create(planInput())
      runA = await createRun(plan, { kind: 'dry_run' })
      runB = await createRun(plan, { kind: 'dry_run' })
    })

    function record(runId: string, object: string, targetId: string, created: boolean): RunRecord {
      return { runId, object, targetId, created }
    }

    it('replaces on (runId, targetId) and streams by object, targetId, then runId', async () => {
      await storage.runRecords.putMany([
        record(runA.id, 'Contact', '003a', true),
        record(runA.id, 'Account', '001b', true),
        record(runB.id, 'Account', '001a', false),
        record(runA.id, 'Account', '001a', true),
      ])
      await storage.runRecords.putMany([record(runA.id, 'Account', '001b', false)])

      expect(await collect(storage.runRecords.forRuns([runA.id, runB.id]))).toEqual([
        record(runA.id, 'Account', '001a', true),
        record(runB.id, 'Account', '001a', false),
        record(runA.id, 'Account', '001b', false),
        record(runA.id, 'Contact', '003a', true),
      ])
      expect(await collect(storage.runRecords.forRuns([runB.id]))).toEqual([record(runB.id, 'Account', '001a', false)])
      expect(await collect(storage.runRecords.forRuns([]))).toEqual([])

      expect(await storage.runRecords.countForRuns([runA.id, runB.id])).toEqual({
        Account: { created: 1, updated: 2 },
        Contact: { created: 1, updated: 0 },
      })
      expect(await storage.runRecords.countForRuns(['missing'])).toEqual({})
    })

    it('refuses a record of a missing run and writes nothing from the batch', async () => {
      await expectNotFound(
        storage.runRecords.putMany([record(runA.id, 'Account', '001a', true), record('missing', 'Account', '001b', true)]),
      )
      expect(await collect(storage.runRecords.forRuns([runA.id]))).toEqual([])
    })

    it('streams more than one page in order', async () => {
      const total = MIGRATION_PAGE_SIZE + 3
      const records = Array.from({ length: total }, (_, i) =>
        record(runA.id, 'Account', `001${String((i * 31) % total).padStart(5, '0')}`, i % 2 === 0),
      )
      await storage.runRecords.putMany(records)
      const streamed = await collect(storage.runRecords.forRuns([runA.id]))
      expect(streamed.map((r) => r.targetId)).toEqual(records.map((r) => r.targetId).sort())
    })

    it('deletes the records of runs that finished before the cutoff only', async () => {
      await storage.runRecords.putMany([
        record(runA.id, 'Account', '001a', true),
        record(runB.id, 'Account', '001b', true),
      ])
      await storage.migrationRuns.update(runA.id, { status: 'succeeded' })
      const cutoff = new Date(clock.ms() + 1).toISOString()
      clock.advance(1000)
      await storage.migrationRuns.update(runB.id, { status: 'succeeded' })
      const runC = await createRun(plan, { kind: 'dry_run' })
      await storage.runRecords.putMany([record(runC.id, 'Account', '001c', true)])

      expect(await storage.runRecords.deleteForRunsFinishedBefore(cutoff)).toBe(1)
      expect(await storage.runRecords.deleteForRunsFinishedBefore(cutoff)).toBe(0)
      expect((await collect(storage.runRecords.forRuns([runA.id, runB.id, runC.id]))).map((r) => r.targetId)).toEqual([
        '001b',
        '001c',
      ])
    })
  })

  // --- Comparisons -------------------------------------------------------------------------

  describe('dataComparisons', () => {
    it('creates, lists newest first, lists active oldest first, and finishes a comparison', async () => {
      const first = await storage.dataComparisons.create(comparisonInput())
      expect(first).toMatchObject({
        planId: null,
        status: 'pending',
        stage: 'prepare',
        jobs: [],
        counts: null,
        errorMessage: null,
        startedAt: clock.iso(),
        finishedAt: null,
      })
      clock.advance(1000)
      const plan = await storage.migrationPlans.create(planInput())
      const second = await storage.dataComparisons.create(comparisonInput({ planId: plan.id }))

      expect((await storage.dataComparisons.list('cli')).map((c) => c.id)).toEqual([second.id, first.id])
      expect((await storage.dataComparisons.list('cli', 1)).map((c) => c.id)).toEqual([second.id])
      expect(await storage.dataComparisons.list('sample')).toEqual([])
      expect((await storage.dataComparisons.listActive()).map((c) => c.id)).toEqual([first.id, second.id])

      clock.advance(1000)
      const finishedAt = clock.iso()
      const done = await storage.dataComparisons.update(first.id, { status: 'succeeded', stage: 'finish' })
      expect(done).toMatchObject({ status: 'succeeded', stage: 'finish', finishedAt })
      expect(await storage.dataComparisons.get(first.id)).toEqual(done)
      expect((await storage.dataComparisons.listActive('cli')).map((c) => c.id)).toEqual([second.id])
      expect(await storage.dataComparisons.listActive('sample')).toEqual([])

      await expectConstraint(storage.dataComparisons.update(first.id, { status: 'running' }), 'migration_value_invalid')
      await expectNotFound(storage.dataComparisons.update('missing', { status: 'running' }))
      await expectNotFound(storage.dataComparisons.create(comparisonInput({ planId: 'missing' })))
      expect(await storage.dataComparisons.get('missing')).toBeNull()
    })

    it('deletes final comparisons finished before the cutoff, keeping active and run-referenced ones', async () => {
      const plan = await storage.migrationPlans.create(planInput())
      const old = await storage.dataComparisons.create(comparisonInput())
      const oldFailed = await storage.dataComparisons.create(comparisonInput())
      const referenced = await storage.dataComparisons.create(comparisonInput())
      const active = await storage.dataComparisons.create(comparisonInput())
      await storage.dataComparisons.update(old.id, { status: 'succeeded' })
      await storage.dataComparisons.update(oldFailed.id, { status: 'failed' })
      await storage.dataComparisons.update(referenced.id, { status: 'succeeded' })
      const copyRun = await createRun(plan, { kind: 'copy_missing', comparisonId: referenced.id })
      await storage.migrationRuns.update(copyRun.id, { status: 'succeeded' })
      const cutoff = new Date(clock.ms() + 1).toISOString()
      clock.advance(1000)
      const recent = await storage.dataComparisons.create(comparisonInput())
      await storage.dataComparisons.update(recent.id, { status: 'succeeded' })
      const feedBefore = await storage.changeFeed.since(0)

      expect(await storage.dataComparisons.deleteFinishedBefore(cutoff)).toBe(2)
      expect(await storage.dataComparisons.deleteFinishedBefore(cutoff)).toBe(0)
      expect(await storage.dataComparisons.get(old.id)).toBeNull()
      expect(await storage.dataComparisons.get(oldFailed.id)).toBeNull()
      expect((await storage.dataComparisons.list('cli')).map((c) => c.id).sort()).toEqual(
        [referenced.id, active.id, recent.id].sort(),
      )
      expect((await storage.migrationRuns.get(copyRun.id))?.comparisonId).toBe(referenced.id)
      expect(await storage.changeFeed.since(0)).toEqual(feedBefore)
    })
  })

  // --- Change feed ---------------------------------------------------------------------------

  describe('change feed', () => {
    it('records run, step, and comparison writes once per row written', async () => {
      const plan = await storage.migrationPlans.create(planInput())
      const before = await storage.changeFeed.currentSeq()

      const run = await createRun(plan)
      expect(await storage.changeFeed.since(before)).toEqual([
        { entity: 'migration_run', entityId: run.id, seq: before + 1 },
      ])

      await storage.migrationRuns.update(run.id, { status: 'running' })
      const steps = await storage.runSteps.createMany(run.id, [
        { seq: 0, object: 'Account', kind: 'export' },
        { seq: 1, object: 'Account', kind: 'load' },
      ])
      await storage.runSteps.update(steps[0]!.id, { status: 'running' })
      expect(await storage.changeFeed.since(before)).toEqual([
        { entity: 'migration_run', entityId: run.id, seq: before + 5 },
      ])

      const comparison = await storage.dataComparisons.create(comparisonInput())
      await storage.dataComparisons.update(comparison.id, { status: 'running' })
      expect(await storage.changeFeed.since(before + 5)).toEqual([
        { entity: 'data_comparison', entityId: comparison.id, seq: before + 7 },
      ])
      expect(await storage.changeFeed.currentSeq()).toBe(before + 7)

      // Plans, ID_Map, and run record writes are not on the feed.
      await storage.migrationPlans.update(plan.id, { name: 'Renamed' })
      await storage.idMap.putMany([
        {
          mode: 'cli',
          sourceOrgId: run.sourceOrgId,
          targetOrgId: run.targetOrgId,
          object: 'Account',
          sourceId: '001a',
          targetId: '001A',
          runId: run.id,
          origin: 'run',
        },
      ])
      await storage.runRecords.putMany([{ runId: run.id, object: 'Account', targetId: '001A', created: true }])
      expect(await storage.changeFeed.currentSeq()).toBe(before + 7)
    })
  })
})
