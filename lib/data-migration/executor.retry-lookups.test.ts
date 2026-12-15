// Retry_Runs fill the lookups of records an earlier run of the family loaded
// (bulk-data-migration task 18.4; Requirements 9.2, 10.6, 13.8). They drive the
// MigrationExecutor against SampleDataGateway, MemoryStorage, and a real
// ScratchIndex file in a temporary Data_Directory.
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MemoryStorage } from '../storage/memory'
import { openScratchIndex } from '../storage/sqlite/scratch-index'
import { createMigrationExecutor } from './executor'
import type { LookupSidecarEntry } from './run-stages'
import { SampleDataGateway } from './sample-data-gateway'
import type { MigrationPlan, MigrationRun, PlanObject, RunKind, RunRecord } from './types'
import { migrationWorkspace } from './workspace'

const SOURCE = 'sample-prod@opendeploy.sample'
const TARGET = 'sample-dev@opendeploy.sample'
const SOURCE_ORG_ID = '00D000000000001AAA'
const TARGET_ORG_ID = '00D000000000002AAA'
const SF_ID = /^[A-Za-z0-9]{15}(?:[A-Za-z0-9]{3})?$/

let dir: string
let sample: SampleDataGateway
let storage: MemoryStorage

const object = (name: string, fields: string[]): PlanObject => ({
  object: name,
  fields,
  filter: { condition: null, limit: null },
  operation: { kind: 'insert' },
  lookupRules: {},
  maskingRules: {},
})

function executor() {
  return createMigrationExecutor({
    storage: () => storage,
    gateway: async () => sample,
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

async function setup(): Promise<MigrationPlan> {
  const env = (label: string, username: string, orgType: 'production' | 'sandbox') =>
    storage.environments.create({ label, username, mode: 'sample', alias: null, orgType, instanceUrl: null })
  const source = (await env('Prod', SOURCE, 'production')).id
  const target = (await env('Dev', TARGET, 'sandbox')).id
  return storage.migrationPlans.create({
    mode: 'sample',
    name: 'P',
    sourceEnvId: source,
    targetEnvId: target,
    // Account.ParentId references Account, so it is a Deferred_Lookup; Contact.AccountId is a nillable In_Plan_Lookup.
    objects: [object('Contact', ['LastName', 'AccountId']), object('Account', ['Name', 'ParentId'])],
    options: { skipMigrated: false },
  })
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

async function targetIdOf(objectName: string, sourceId: string): Promise<string | undefined> {
  const scope = { mode: 'sample' as const, sourceOrgId: SOURCE_ORG_ID, targetOrgId: TARGET_ORG_ID, object: objectName }
  for await (const e of storage.idMap.forObject(scope)) if (e.sourceId === sourceId) return e.targetId
  return undefined
}

async function sidecar(runId: string, objectName: string): Promise<LookupSidecarEntry[]> {
  const file = path.join(migrationWorkspace(runId, dir).dir, 'lookups', `${objectName}.jsonl`)
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch {
    return []
  }
  return text
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as LookupSidecarEntry)
}

async function recordsOf(runId: string): Promise<RunRecord[]> {
  const out: RunRecord[] = []
  for await (const r of storage.runRecords.forRuns([runId])) out.push(r)
  return out
}

const targetRecord = (objectName: string, id: string) => sample.records(TARGET, objectName).find((r) => r.Id === id)!

/** A source Account that a child Account (ParentId) and a Contact (AccountId) both reference. */
function scenario() {
  const accounts = sample.records(SOURCE, 'Account')
  const parent = accounts.find(
    (p) => accounts.some((a) => a.ParentId === p.Id) && sample.records(SOURCE, 'Contact').some((c) => c.AccountId === p.Id),
  )!
  const child = accounts.find((a) => a.ParentId === parent.Id)!
  const contact = sample.records(SOURCE, 'Contact').find((c) => c.AccountId === parent.Id)!
  return { parent, child, contact }
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'migration-retry-lookups-'))
  sample = new SampleDataGateway()
  storage = new MemoryStorage()
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

describe('Retry_Run lookup fill', () => {
  it('sets the blanked and deferred lookups of records the parent run loaded once the referenced record loads', async () => {
    const plan = await setup()
    const { parent, child, contact } = scenario()
    sample.injectRowFailures({ sobject: 'Account', op: 'insert', match: (row) => row.Name === parent.Name, times: 1 })

    const first = await execute(await start(plan, 'run'))
    expect(first.status).toBe('partially_succeeded')
    const childTarget = (await targetIdOf('Account', child.Id))!
    const contactTarget = (await targetIdOf('Contact', contact.Id))!
    expect(await targetIdOf('Account', parent.Id)).toBeUndefined()
    expect(targetRecord('Account', childTarget).ParentId).toBe('')
    expect(targetRecord('Contact', contactTarget).AccountId).toBe('')

    // The parent run kept id-only sidecars next to its Error_Files (R13.8).
    const firstWs = migrationWorkspace(first.id, dir).dir
    expect((await readdir(firstWs)).sort()).toEqual(['errors', 'lookups'])
    const accountSidecar = await sidecar(first.id, 'Account')
    const contactSidecar = await sidecar(first.id, 'Contact')
    expect(accountSidecar).toContainEqual({ sourceId: child.Id, targetId: childTarget, fields: { ParentId: parent.Id } })
    expect(contactSidecar).toContainEqual({ sourceId: contact.Id, targetId: contactTarget, fields: { AccountId: parent.Id } })
    for (const entry of [...accountSidecar, ...contactSidecar]) {
      expect(Object.keys(entry).sort()).toEqual(['fields', 'sourceId', 'targetId'])
      for (const id of [entry.sourceId, entry.targetId, ...Object.values(entry.fields)]) expect(id).toMatch(SF_ID)
    }

    const retry = await execute(await start(plan, 'retry', first.id))
    expect(retry.status).toBe('succeeded')
    const steps = await storage.runSteps.list(retry.id)
    expect(steps.map((s) => `${s.kind}:${s.object}`)).toEqual([
      'export:Account',
      'export:Contact',
      'load:Account',
      'deferred_update:Account',
      'deferred_update:Contact',
    ])
    const parentTarget = (await targetIdOf('Account', parent.Id))!
    expect(parentTarget).toBeDefined()
    expect(targetRecord('Account', childTarget).ParentId).toBe(parentTarget)
    expect(targetRecord('Contact', contactTarget).AccountId).toBe(parentTarget)
    const contactStep = steps.find((s) => s.kind === 'deferred_update' && s.object === 'Contact')!
    expect(contactStep.counts).toMatchObject({ succeeded: contactSidecar.length, failed: 0 })

    // Rollback data: the retry only recorded the record it inserted, so a Rollback still deletes
    // exactly what the family inserted and counts no updated records.
    expect(await recordsOf(retry.id)).toEqual([expect.objectContaining({ object: 'Account', targetId: parentTarget, created: true })])

    // The fields that were set are gone from the parent's sidecars.
    expect((await sidecar(first.id, 'Account')).some((e) => e.sourceId === child.Id)).toBe(false)
    expect(await sidecar(first.id, 'Contact')).toEqual([])
  })

  it('fills the lookups of the family from a retry of a retry', async () => {
    const plan = await setup()
    const { parent, child, contact } = scenario()
    sample.injectRowFailures({ sobject: 'Account', op: 'insert', match: (row) => row.Name === parent.Name, times: 2 })

    const first = await execute(await start(plan, 'run'))
    const retry1 = await execute(await start(plan, 'retry', first.id))
    expect(retry1.status).toBe('partially_succeeded')
    expect(await targetIdOf('Account', parent.Id)).toBeUndefined()
    // Still unresolved, so the sidecar entries stay for the next retry.
    expect((await sidecar(first.id, 'Contact')).some((e) => e.sourceId === contact.Id)).toBe(true)

    const retry2 = await execute(await start(plan, 'retry', retry1.id))
    expect(retry2.status).toBe('succeeded')
    const parentTarget = (await targetIdOf('Account', parent.Id))!
    expect(parentTarget).toBeDefined()
    expect(targetRecord('Account', (await targetIdOf('Account', child.Id))!).ParentId).toBe(parentTarget)
    expect(targetRecord('Contact', (await targetIdOf('Contact', contact.Id))!).AccountId).toBe(parentTarget)
    expect(await sidecar(first.id, 'Contact')).toEqual([])
  })
})
