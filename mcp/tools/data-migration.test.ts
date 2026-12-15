// Data migration tools through the dispatch pipeline (bulk-data-migration task 15.6;
// R14.1, R14.4, R14.5, R14.6, R14.7, R14.8). A real DataMigrationService and a
// real MigrationExecutor run on MemoryStorage with SampleDataGateway and a
// SQLite ScratchIndex in a temporary Data_Directory, so an agent's Dry_Run,
// Migration_Run, and Data_Comparison run to the end on the sample data.
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resetConfigForTests } from '@/lib/config'
import { createMigrationExecutor, type MigrationExecutor } from '@/lib/data-migration/executor'
import { SampleDataGateway } from '@/lib/data-migration/sample-data-gateway'
import { createDataMigrationService, type DataMigrationService } from '@/lib/data-migration/service'
import type { MigrationPlan } from '@/lib/data-migration/types'
import { createAssistantActions } from '@/lib/deployment-assistant'
import { SAMPLE_ORGS, toAuthorizedOrg } from '@/lib/salesforce/sample-orgs'
import type { Environment, OrgType } from '@/lib/storage'
import { MemoryStorage } from '@/lib/storage/memory'
import { openScratchIndex } from '@/lib/storage/sqlite/scratch-index'
import type { AgentAccessLevel } from '../access/levels'
import { MIGRATION_TOOL_NAMES } from '../access/migration-gate'
import { createAddresses } from '../addresses'
import { dispatch, type DispatchDeps, type DispatchExtra, type ToolCallResult } from '../pipeline'
import { createSessionLimiter } from '../rate-limit'
import type { McpServices } from '../services'
import type { AnyToolDefinition, ElicitationPort } from '../tool'
import { dataMigrationTools } from './data-migration'
import { TOOL_CATALOG } from './index'

const CLIENT = { name: 'claude-code', version: '1.2.3' }
const addresses = createAddresses('http://127.0.0.1:3000')
const noElicit: ElicitationPort = { supported: false, request: () => Promise.reject(new Error('no elicitation')) }
const savedEnv = { source: process.env.OPENDEPLOY_ORG_SOURCE, dataDir: process.env.OPENDEPLOY_DATA_DIR }

/** Strings a tool result must never carry: the plan's filter and masking value, and sample record values. */
const SECRET_CONDITION = "Name != 'Zeta Secret Holdings'"
const SECRET_MASK = 'masked-secret-value'
const RECORD_VALUES = ['Zeta Secret Holdings', SECRET_MASK, 'Acme Corporation', 'Globex', 'Initech', 'ACC-0', '(555) 010-']

/** Tool names that would create, edit, or delete plans, retry, roll back, or copy records (R14.7). */
const FORBIDDEN_NAME =
  /(create|save|edit|update|delete|remove|duplicate|rename)_(migration_)?plan|plan_(create|save|edit|update|delete)|retry_(migration|run|data)|rollback|roll_back|copy|cancel_migration/i

let storage: MemoryStorage
let gateway: SampleDataGateway
let service: DataMigrationService
let executor: MigrationExecutor
let deps: DispatchDeps
let dataDir: string
let dev: Environment
let qa: Environment
let prod: Environment

const tool = (name: string): AnyToolDefinition => {
  const found = dataMigrationTools.find((t) => t.name === name)
  if (!found) throw new Error(`no tool ${name}`)
  return found
}

function extra(): DispatchExtra {
  return {
    session: {
      id: 'session-1',
      transport: 'stdio',
      client: CLIENT,
      capabilities: undefined,
      limiter: createSessionLimiter({ now: Date.now }),
      elicit: noElicit,
    },
  }
}

const results: ToolCallResult[] = []

async function call(name: string, args: Record<string, unknown>): Promise<ToolCallResult> {
  const result = await dispatch(tool(name), args, extra(), deps)
  results.push(result)
  return result
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function value(result: ToolCallResult): any {
  expect(result.isError, JSON.stringify(result.structuredContent)).toBeUndefined()
  return result.structuredContent
}

function failure(result: ToolCallResult): { errorCode: string; message: string } {
  expect(result.isError).toBe(true)
  return result.structuredContent as { errorCode: string; message: string }
}

/** Every string an MCP_Client sees: structured content and text content. */
const seen = (all: readonly unknown[]) => JSON.stringify(all)

function expectValueFree(all: readonly unknown[]) {
  const text = seen(all)
  for (const secret of RECORD_VALUES) expect(text, `a tool result carried "${secret}"`).not.toContain(secret)
  expect(text).not.toContain(SECRET_CONDITION)
}

async function env(label: string, key: string, orgType: OrgType): Promise<Environment> {
  return storage.environments.create({
    username: `sample-${key}@opendeploy.sample`,
    alias: `sample-${key}`,
    label,
    orgType,
    instanceUrl: null,
    mode: 'sample',
  })
}

async function plan(name: string, source: Environment, target: Environment): Promise<MigrationPlan> {
  return storage.migrationPlans.create({
    mode: 'sample',
    name,
    sourceEnvId: source.id,
    targetEnvId: target.id,
    objects: [
      {
        object: 'Account',
        fields: ['Name', 'Legacy_Id__c'],
        filter: { condition: SECRET_CONDITION, limit: null },
        operation: { kind: 'upsert', externalIdField: 'Legacy_Id__c' },
        lookupRules: {},
        maskingRules: { Name: { kind: 'fixed', value: SECRET_MASK } },
      },
    ],
    options: { skipMigrated: true },
  })
}

async function setLevel(target: Environment, level: AgentAccessLevel) {
  await storage.accessLevels.set('environment', target.id, level)
}

/** Ticks the executor until nothing is active. */
async function drain() {
  for (let i = 0; i < 20; i++) {
    await executor.tick()
    await executor.idle()
    const [runs, comparisons] = await Promise.all([storage.migrationRuns.listActive('sample'), storage.dataComparisons.listActive()])
    if (runs.length === 0 && comparisons.length === 0) return
  }
  throw new Error('the executor did not finish its runs')
}

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), 'od-mcp-migration-'))
  process.env.OPENDEPLOY_ORG_SOURCE = 'sample'
  process.env.OPENDEPLOY_DATA_DIR = dataDir
  resetConfigForTests()
  results.length = 0
  storage = new MemoryStorage()
  await storage.agentSettings.set({ enabled: true })
  gateway = new SampleDataGateway()
  const orgs = async () => SAMPLE_ORGS.map(toAuthorizedOrg)
  service = createDataMigrationService({
    storage: () => storage,
    gateway: async () => gateway,
    mode: () => 'sample',
    orgs,
    dataDir: () => dataDir,
  })
  executor = createMigrationExecutor({
    storage: () => storage,
    gateway: async () => gateway,
    dataDir: () => dataDir,
    openScratchIndex,
    openComparisonIndex: openScratchIndex,
    random: () => 0.5,
    sleep: async () => undefined,
    orgs,
    log: () => undefined,
  })
  dev = await env('Dev', 'dev', 'sandbox')
  qa = await env('QA', 'qa', 'sandbox')
  prod = await env('Production', 'prod', 'production')
  deps = {
    storage: () => storage,
    mode: () => 'sample',
    services: () => ({ storage, dataMigration: service }) as unknown as McpServices,
    serviceAvailable: () => true,
    settingsAddress: () => addresses.agentAccessSettings(),
    outputCheck: 'throw',
    stderr: () => undefined,
  }
})

afterEach(async () => {
  executor.stop()
  await executor.idle()
  for (const [key, saved] of [['OPENDEPLOY_ORG_SOURCE', savedEnv.source], ['OPENDEPLOY_DATA_DIR', savedEnv.dataDir]] as const) {
    if (saved === undefined) delete process.env[key]
    else process.env[key] = saved
  }
  resetConfigForTests()
  await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

describe('catalog (R14.1, R14.7)', () => {
  it('registers the seven migration tools and nothing that edits plans, retries, rolls back, or copies', () => {
    const names = dataMigrationTools.map((t) => t.name)
    expect(names).toEqual([...MIGRATION_TOOL_NAMES])
    const catalog = TOOL_CATALOG.map((t) => t.name)
    for (const name of names) expect(catalog).toContain(name)
    expect(catalog.filter((name) => FORBIDDEN_NAME.test(name))).toEqual([])
    expect(catalog.filter((name) => /migration|comparison/.test(name)).sort()).toEqual([...names].sort())

    for (const t of dataMigrationTools) {
      expect(t.group).toBe('data')
      expect(t.category).toBe(t.name === 'start_migration_run' ? 'data-nonprod-write' : 'read')
      expect(t.annotations.readOnlyHint).toBe(t.name !== 'start_migration_run')
      expect(t.annotations.destructiveHint).toBe(false)
      expect(t.description).toMatch(/Cannot start an Approval_Request/)
    }
  })

  it('the committed catalog snapshot has the seven tools and no plan editing, retry, rollback, or copy tool', () => {
    const snapshot = JSON.parse(readFileSync(path.join(__dirname, '..', 'catalog.snapshot.json'), 'utf8')) as { tools: string[] }
    for (const name of MIGRATION_TOOL_NAMES) expect(snapshot.tools).toContain(name)
    expect(snapshot.tools.filter((name) => FORBIDDEN_NAME.test(name))).toEqual([])
  })

  it('the Deployment_Assistant offers the same operations and none that edits plans, retries, rolls back, or copies', () => {
    const actions = Object.keys(createAssistantActions({ dataMigration: service, storage: () => storage, mode: () => 'sample' }))
    for (const name of ['listMigrationPlans', 'getMigrationPlan', 'startMigrationDryRun', 'startMigrationRun', 'getMigrationRun', 'startDataComparison', 'getDataComparison']) {
      expect(actions).toContain(name)
    }
    const forbidden = /(save|create|edit|update|delete|duplicate)(Migration)?Plan|retry(Migration|Run)|rollback|rollBack|copyMissing|copyRecords/i
    expect(actions.filter((name) => forbidden.test(name))).toEqual([])
  })
})

describe('start_migration_run idempotency (R14.5)', () => {
  it('refuses a call without an idempotencyKey before anything starts', async () => {
    const p = await plan('Seed QA', dev, qa)
    await setLevel(dev, 'read-only')
    await setLevel(qa, 'non-production')
    expect(failure(await call('start_migration_run', { planId: p.id })).errorCode).toBe('invalid_input')
    expect(await storage.migrationRuns.listForPlan(p.id)).toEqual([])
  })

  it('returns the earlier Migration_Run for a repeated key and starts another for a new key', async () => {
    const p = await plan('Seed QA', dev, qa)
    await setLevel(dev, 'read-only')
    await setLevel(qa, 'non-production')
    const first = value(await call('start_migration_run', { planId: p.id, idempotencyKey: 'run-1' }))
    expect(first.run).toMatchObject({ kind: 'run', actor: 'agent', planId: p.id })
    const again = value(await call('start_migration_run', { planId: p.id, idempotencyKey: 'run-1' }))
    expect(again.run.id).toBe(first.run.id)
    expect((await storage.migrationRuns.listForPlan(p.id)).filter((r) => r.kind === 'run')).toHaveLength(1)

    // After the first run finishes, a new key starts a second run.
    await drain()
    const second = value(await call('start_migration_run', { planId: p.id, idempotencyKey: 'run-2' }))
    expect(second.run.id).not.toBe(first.run.id)
    expect((await storage.migrationRuns.listForPlan(p.id)).filter((r) => r.kind === 'run')).toHaveLength(2)
  })
})

describe('Agent_Activity_Log (R14.8)', () => {
  it('records one entry per migration tool call, including replays and refusals', async () => {
    const p = await plan('Seed QA', dev, qa)
    await setLevel(dev, 'read-only')
    await setLevel(qa, 'non-production')
    await call('list_migration_plans', {})
    await call('get_migration_plan', { planId: p.id })
    const dry = value(await call('start_migration_dry_run', { planId: p.id }))
    await call('get_migration_run', { runId: dry.run.id })
    await call('start_migration_run', { planId: p.id, idempotencyKey: 'audit-1' })
    await call('start_migration_run', { planId: p.id, idempotencyKey: 'audit-1' })
    const comparison = value(await call('start_data_comparison', { planId: p.id }))
    await call('get_data_comparison', { comparisonId: comparison.comparison.id })
    await setLevel(qa, 'read-only')
    await call('start_migration_run', { planId: p.id, idempotencyKey: 'audit-2' })

    const { items } = await storage.agentAudit.list({ limit: 100 })
    const tools = items.filter((e) => e.kind === 'tool' && MIGRATION_TOOL_NAMES.includes(e.toolName as never))
    expect(tools).toHaveLength(results.length)
    const byTool = (name: string) => tools.filter((e) => e.toolName === name)
    for (const name of MIGRATION_TOOL_NAMES) expect(byTool(name).length, name).toBeGreaterThan(0)

    const runs = byTool('start_migration_run')
    expect(runs.map((e) => e.outcome).sort()).toEqual(['denied', 'ok', 'replayed'])
    expect(runs.every((e) => e.category === 'data-nonprod-write')).toBe(true)
    expect(runs.find((e) => e.outcome === 'denied')?.errorCode).toBe('permission_denied')
    for (const entry of tools) {
      expect(entry).toMatchObject({ transport: 'stdio', sessionId: 'session-1', clientName: CLIENT.name })
      if (entry.toolName !== 'list_migration_plans') expect(entry.environmentIds.sort()).toEqual([dev.id, qa.id].sort())
    }
    expectValueFree(items)
  })
})

describe('production refusal (R14.4)', () => {
  it('refuses an agent run into a Production_Environment at every level, with no Approval_Request and no run', async () => {
    const p = await plan('Into prod', qa, prod)
    await setLevel(qa, 'full-with-approval')
    for (const level of ['read-only', 'non-production', 'full-with-approval'] as const) {
      await setLevel(prod, level)
      const refused = failure(await call('start_migration_run', { planId: p.id, idempotencyKey: `prod-${level}` }))
      expect(refused.errorCode).toBe('production_migration_ui_only')
      expect(refused.message).toContain('Data_Migration_Screen')
    }
    expect(await storage.approvals.list()).toEqual([])
    expect(await storage.migrationRuns.listForPlan(p.id)).toEqual([])

    // A Dry_Run and a comparison of the same plan read both orgs and are allowed.
    expect(value(await call('start_migration_dry_run', { planId: p.id })).run.kind).toBe('dry_run')
  })
})

describe('a sample-mode run started by an agent (R14.1, R14.6)', () => {
  it('runs a Dry_Run, a Migration_Run, and a Data_Comparison to the end and returns only counts and statuses', async () => {
    const p = await plan('Seed QA', dev, qa)
    await setLevel(dev, 'read-only')
    await setLevel(qa, 'non-production')

    const listed = value(await call('list_migration_plans', {}))
    expect(listed.plans).toEqual([expect.objectContaining({ id: p.id, sourceLabel: 'Dev', targetLabel: 'QA', objectCount: 1 })])
    const got = value(await call('get_migration_plan', { planId: p.id }))
    expect(got.plan.objects[0]).toMatchObject({ object: 'Account', filtered: true, maskingRules: { Name: 'fixed' } })

    // Dry_Run.
    const dry = value(await call('start_migration_dry_run', { planId: p.id }))
    expect(dry).toMatchObject({ final: false, run: { kind: 'dry_run', actor: 'agent' } })
    await drain()
    const dryDone = value(await call('get_migration_run', { runId: dry.run.id }))
    expect(dryDone, JSON.stringify(dryDone)).toMatchObject({ final: true, nextAction: null, run: { status: 'succeeded' } })
    expect(dryDone.run.totals.dryRun.objects[0]).toMatchObject({ object: 'Account' })
    expect(dryDone.run.totals.dryRun.totalRows).toBeGreaterThan(0)
    expect(dryDone.run.totals.succeeded).toBe(0)

    // Migration_Run.
    const run = value(await call('start_migration_run', { planId: p.id, idempotencyKey: 'seed-qa-1' }))
    expect(run).toMatchObject({ final: false, sourceLabel: 'Dev', targetLabel: 'QA', run: { kind: 'run', actor: 'agent' } })
    await drain()
    const done = value(await call('get_migration_run', { runId: run.run.id }))
    expect(done, JSON.stringify(done)).toMatchObject({ final: true, run: { status: 'succeeded', actor: 'agent' } })
    expect(done.run.totals.succeeded).toBeGreaterThan(0)
    expect(done.run.totals.failed).toBe(0)
    expect(done.run.steps.length).toBeGreaterThan(0)
    for (const step of done.run.steps) expect(Object.keys(step).sort()).toEqual(['counts', 'errorMessage', 'hasErrorFile', 'jobCount', 'kind', 'object', 'seq', 'status'])
    // The records were written to the target org with the masking value.
    expect(gateway.records(qa.username, 'Account').some((row) => row.Name === SECRET_MASK)).toBe(true)

    const relisted = value(await call('list_migration_plans', {}))
    expect(relisted.plans[0].latestRun).toMatchObject({ id: run.run.id, status: 'succeeded' })

    // Data_Comparison of the plan.
    const comparison = value(await call('start_data_comparison', { planId: p.id }))
    expect(comparison).toMatchObject({ final: false, comparison: { actor: 'agent', counts: null } })
    await drain()
    const compared = value(await call('get_data_comparison', { comparisonId: comparison.comparison.id }))
    expect(compared, JSON.stringify(compared)).toMatchObject({ final: true, comparison: { status: 'succeeded' } })
    const counts = compared.comparison.counts.Account
    expect(Object.keys(counts).sort()).toEqual(['different', 'duplicate_key', 'identical', 'only_in_source', 'only_in_target'])
    expect(Object.values(counts).reduce((a: number, b) => a + (b as number), 0)).toBeGreaterThan(0)

    // R14.6: no record values, filter condition, or masking value in any result or summary.
    expect(results.length).toBe(9)
    expectValueFree(results)
  })

  it('the Deployment_Assistant starts a sample-mode run as the agent and reads its counts without record values', async () => {
    const p = await plan('Seed QA', dev, qa)
    await setLevel(dev, 'read-only')
    await setLevel(qa, 'non-production')
    const actions = createAssistantActions({ dataMigration: service, storage: () => storage, mode: () => 'sample' })

    const started = (await actions.startMigrationRun({ planId: p.id })) as { started: boolean; run: { id: string; actor: string } }
    expect(started, JSON.stringify(started)).toMatchObject({ started: true, run: { actor: 'agent' } })
    await drain()
    const done = await actions.getMigrationRun({ runId: started.run.id })
    expect(done, JSON.stringify(done)).toMatchObject({ final: true, source: 'Dev', target: 'QA', run: { status: 'succeeded' } })
    expect((done as { run: { totals: { succeeded: number } } }).run.totals.succeeded).toBeGreaterThan(0)

    const comparison = (await actions.startDataComparison({ planId: p.id })) as { comparison: { id: string } }
    await drain()
    const compared = await actions.getDataComparison({ comparisonId: comparison.comparison.id })
    expect(compared, JSON.stringify(compared)).toMatchObject({ comparison: { status: 'succeeded' } })
    expectValueFree([started, done, comparison, compared])
  })
})
