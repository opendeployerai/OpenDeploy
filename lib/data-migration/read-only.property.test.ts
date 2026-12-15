/**
 * Property 19: Read-only orgs.
 *
 * **Validates: Requirements 6.6, 13.4, 15.14**
 *
 * For all generated plans executed against a recording gateway, every call to
 * the source org during a Migration_Run (and its Retry_Run, copy run, and
 * Rollback) is a describe, count, user lookup, or export. Every call to either
 * org during a Dry_Run or a Data_Comparison is one of those kinds, and no
 * ingest call is made.
 *
 * Level: the real MigrationExecutor and `runComparison`, driven against
 * SampleDataGateway wrapped in a recorder, MemoryStorage, and a real SQLite
 * ScratchIndex in a temporary Data_Directory. Each iteration runs the whole
 * pipeline (up to two runs, with Bulk API jobs simulated and files on disk),
 * so the run count is 30.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { MemoryStorage } from '../storage/memory'
import { openScratchIndex } from '../storage/sqlite/scratch-index'
import { runComparison, type ComparisonContext } from './compare'
import { createJobWaiter, createMigrationExecutor } from './executor'
import type { DataGateway } from './gateway'
import { SampleDataGateway } from './sample-data-gateway'
import type { ComparisonObjectSpec, LookupRule, MatchKey, MigrationPlan, MigrationRun, PlanObject, RunKind } from './types'

const RUNS = { numRuns: 30 }

const SOURCE = 'sample-prod@opendeploy.sample'
const TARGET = 'sample-dev@opendeploy.sample'
const SOURCE_ORG_ID = '00D000000000001AAA'
const TARGET_ORG_ID = '00D000000000002AAA'

/** The DataGateway methods that only read an org (describe, count, user lookup, export). */
const READ_METHODS = new Set(['listObjects', 'describe', 'count', 'userId', 'startExport', 'waitExport'])

type Call = { method: keyof DataGateway; org: string }

/** Delegates every call to `sample` and records the method and the org it was made against. */
function recordingGateway(sample: SampleDataGateway, calls: Call[]): DataGateway {
  const note = (method: keyof DataGateway, org: string) => calls.push({ method, org })
  return {
    mode: sample.mode,
    listObjects: (org) => (note('listObjects', org), sample.listObjects(org)),
    describe: (org, sobject) => (note('describe', org), sample.describe(org, sobject)),
    count: (org, query) => (note('count', org), sample.count(org, query)),
    userId: (org, username) => (note('userId', org), sample.userId(org, username)),
    startExport: (input) => (note('startExport', input.org), sample.startExport(input)),
    waitExport: (input) => (note('waitExport', input.org), sample.waitExport(input)),
    startIngest: (input) => (note('startIngest', input.org), sample.startIngest(input)),
    waitIngest: (input) => (note('waitIngest', input.org), sample.waitIngest(input)),
    ingestResults: (input) => (note('ingestResults', input.org), sample.ingestResults(input)),
  }
}

const writes = (calls: Call[], org?: string) => calls.filter((c) => !READ_METHODS.has(c.method) && (org === undefined || c.org === org))

/* ------------------------------------------------------------ generators */

type ObjectShape = { required: string; optional: string[]; externalId: string | null; owner: boolean }

const SHAPES: Record<string, ObjectShape> = {
  Account: { required: 'Name', optional: ['AccountNumber', 'Industry', 'Phone', 'AnnualRevenue', 'ParentId', 'Legacy_Id__c', 'Tier__c'], externalId: 'Legacy_Id__c', owner: true },
  Contact: { required: 'LastName', optional: ['FirstName', 'Email', 'Phone', 'AccountId', 'Legacy_Id__c'], externalId: 'Legacy_Id__c', owner: true },
  Opportunity: { required: 'Name', optional: ['StageName', 'CloseDate', 'Amount', 'IsPrivate', 'AccountId', 'Legacy_Id__c'], externalId: 'Legacy_Id__c', owner: true },
  Project__c: { required: 'Name', optional: ['Account__c', 'Budget__c', 'Start_Date__c', 'Active__c', 'Code__c'], externalId: 'Code__c', owner: false },
}

const ownerRule: fc.Arbitrary<LookupRule> = fc.oneof(
  fc.record({ kind: fc.constant('match' as const), matchField: fc.constant('Username'), fallback: fc.constantFrom('blank' as const, 'fail' as const) }),
  fc.constant({ kind: 'blank' as const }),
)

function planObject(name: string): fc.Arbitrary<PlanObject> {
  const shape = SHAPES[name]
  return fc
    .record({
      optional: fc.subarray(shape.optional),
      owner: shape.owner ? fc.option(ownerRule, { nil: null }) : fc.constant(null),
      limit: fc.option(fc.integer({ min: 1, max: 6 }), { nil: null }),
      upsert: fc.boolean(),
    })
    .map(({ optional, owner, limit, upsert }): PlanObject => {
      const fields = [shape.required, ...optional, ...(owner ? ['OwnerId'] : [])]
      const ext = shape.externalId !== null && fields.includes(shape.externalId) ? shape.externalId : null
      return {
        object: name,
        fields,
        filter: { condition: null, limit },
        operation: upsert && ext !== null ? { kind: 'upsert', externalIdField: ext } : { kind: 'insert' },
        lookupRules: owner ? { OwnerId: owner } : {},
        maskingRules: {},
      }
    })
}

const planObjects: fc.Arbitrary<PlanObject[]> = fc
  .subarray(Object.keys(SHAPES), { minLength: 1 })
  .chain((names) => fc.tuple(...names.map(planObject)))
  .map((objects) => [...objects])

type Scenario = 'dry_run' | 'run' | 'retry' | 'rollback' | 'copy_missing' | 'comparison'

const scenario = fc.record({
  objects: planObjects,
  skipMigrated: fc.boolean(),
  scenario: fc.constantFrom<Scenario>('dry_run', 'run', 'retry', 'rollback', 'copy_missing', 'comparison'),
  /** Rows the target rejects in the first load, so a Retry_Run has rows to load again. */
  injectedFailures: fc.integer({ min: 0, max: 3 }),
  matchKey: fc.constantFrom('external_id', 'composite', 'id_map'),
})

/* --------------------------------------------------------------- harness */

type Harness = {
  sample: SampleDataGateway
  storage: MemoryStorage
  calls: Call[]
  dir: string
}

async function setup(h: Harness, objects: PlanObject[], skipMigrated: boolean): Promise<MigrationPlan> {
  const env = (label: string, username: string, orgType: 'production' | 'sandbox') =>
    h.storage.environments.create({ label, username, mode: 'sample', alias: null, orgType, instanceUrl: null })
  const source = (await env('Prod', SOURCE, 'production')).id
  const target = (await env('Dev', TARGET, 'sandbox')).id
  return h.storage.migrationPlans.create({ mode: 'sample', name: 'P', sourceEnvId: source, targetEnvId: target, objects, options: { skipMigrated } })
}

async function execute(
  h: Harness,
  plan: MigrationPlan,
  kind: RunKind,
  extra: { parentRunId?: string | null; onlySourceIds?: Record<string, string[]> } = {},
): Promise<MigrationRun> {
  const created = await h.storage.migrationRuns.create({
    mode: 'sample',
    planId: plan.id,
    kind,
    parentRunId: extra.parentRunId ?? null,
    ...(extra.onlySourceIds ? { onlySourceIds: extra.onlySourceIds } : {}),
    planSnapshot: plan,
    sourceEnvId: plan.sourceEnvId,
    targetEnvId: plan.targetEnvId,
    sourceOrgId: SOURCE_ORG_ID,
    targetOrgId: TARGET_ORG_ID,
    actor: 'user',
  })
  if (!created.ok) throw new Error(`run refused: ${JSON.stringify(created)}`)
  const gateway = recordingGateway(h.sample, h.calls)
  const ex = createMigrationExecutor({
    storage: () => h.storage,
    gateway: async () => gateway,
    dataDir: () => h.dir,
    openScratchIndex,
    random: () => 0.5,
    sleep: async () => undefined,
    pollDelayMs: 0,
    // A generated plan may fail; this property is only about which calls are made.
    log: () => undefined,
  })
  await ex.tick()
  await ex.idle()
  const run = (await h.storage.migrationRuns.get(created.run.id))!
  expect(['succeeded', 'partially_succeeded', 'failed']).toContain(run.status)
  return run
}

function comparisonSpec(po: PlanObject, key: string): ComparisonObjectSpec {
  const shape = SHAPES[po.object]
  // Tier__c exists only in the source org, so it cannot be compared.
  const compared = po.fields.filter((f) => f !== 'Tier__c')
  const matchKey: MatchKey =
    key === 'external_id' && shape.externalId !== null
      ? { kind: 'external_id', field: shape.externalId }
      : key === 'composite'
        ? { kind: 'composite', fields: [shape.required] }
        : { kind: 'id_map' }
  return { object: po.object, comparedFields: compared, sourceFilter: po.filter, targetFilter: null, matchKey }
}

async function compare(h: Harness, plan: MigrationPlan, key: string) {
  const gateway = recordingGateway(h.sample, h.calls)
  const comparison = await h.storage.dataComparisons.create({
    mode: 'sample',
    planId: plan.id,
    sourceEnvId: plan.sourceEnvId,
    targetEnvId: plan.targetEnvId,
    spec: { objects: plan.objects.map((po) => comparisonSpec(po, key)) },
    actor: 'user',
  })
  const context: ComparisonContext = {
    source: { org: SOURCE, orgId: SOURCE_ORG_ID },
    target: { org: TARGET, orgId: TARGET_ORG_ID },
  }
  const done = await runComparison(comparison.id, context, {
    gateway,
    storage: h.storage,
    waiter: createJobWaiter({ gateway: () => gateway, storage: () => h.storage, sleep: async () => {} }),
    openIndex: openScratchIndex,
    dataDir: h.dir,
  })
  expect(['succeeded', 'failed']).toContain(done.status)
}

/* ---------------------------------------------------------------- property */

describe('Property 19: Read-only orgs', () => {
  it('reads the source org only, and both orgs only during a Dry_Run or a Data_Comparison', async () => {
    await fc.assert(
      fc.asyncProperty(scenario, async (s) => {
        const h: Harness = {
          sample: new SampleDataGateway(),
          storage: new MemoryStorage(),
          calls: [],
          dir: await mkdtemp(path.join(tmpdir(), 'migration-read-only-')),
        }
        try {
          const plan = await setup(h, s.objects, s.skipMigrated)

          if (s.scenario === 'dry_run' || s.scenario === 'comparison') {
            if (s.scenario === 'dry_run') await execute(h, plan, 'dry_run')
            else await compare(h, plan, s.matchKey)
            expect(h.calls.length).toBeGreaterThan(0)
            expect(writes(h.calls)).toEqual([])
            return
          }

          if (s.injectedFailures > 0) {
            h.sample.injectRowFailures({ sobject: s.objects[0].object, org: TARGET, match: () => true, times: s.injectedFailures })
          }

          if (s.scenario === 'copy_missing') {
            // A copy loads only the source records a comparison found missing in the target (R16.2).
            const onlySourceIds = Object.fromEntries(
              s.objects.map((po) => [po.object, h.sample.records(SOURCE, po.object).slice(0, 3).map((r) => r.Id)]),
            )
            await execute(h, plan, 'copy_missing', { onlySourceIds })
            expect(writes(h.calls, SOURCE)).toEqual([])
            return
          }

          const first = await execute(h, plan, 'run')
          expect(writes(h.calls, SOURCE)).toEqual([])
          if (s.scenario === 'run') return

          h.sample.clearInjectedFailures()
          h.calls.length = 0
          await execute(h, plan, s.scenario, { parentRunId: first.id })
          expect(writes(h.calls, SOURCE)).toEqual([])
        } finally {
          await rm(h.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
        }
      }),
      RUNS,
    )
  }, 300_000)
})
