import { beforeEach, describe, expect, it } from 'vitest'

import { createAssistantActions, type AssistantActions, type AssistantDataMigration } from './deployment-assistant'
import { createDataMigrationService } from './data-migration/service'
import type { MigrationPlan } from './data-migration/types'
import type { AgentAccessLevel, Environment, OrgType } from './storage'
import { MemoryStorage } from './storage/memory'

// bulk-data-migration R14.1, R14.6, R14.7: the Deployment_Assistant's data migration tools call the
// DataMigrationService with the `agent` actor, behind the same migrationToolGate as the MCP_Server.

const SECRET_CONDITION = "Name = 'Acme Secret'"
const SECRET_MASK = 'masked-secret-value'

let storage: MemoryStorage
let actions: AssistantActions
let calls: { op: string; actor: string }[]
let dev: Environment
let qa: Environment
let prod: Environment

async function env(label: string, orgType: OrgType): Promise<Environment> {
  return storage.environments.create({
    username: `${label.toLowerCase()}@x.sample`,
    alias: label.toLowerCase(),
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

beforeEach(async () => {
  storage = new MemoryStorage()
  // No authorized orgs, so a start that passes the gate stops at the service's availability check.
  const real = createDataMigrationService({ storage: () => storage, mode: () => 'sample', orgs: async () => [] })
  calls = []
  const service: AssistantDataMigration = {
    ...real,
    startDryRun: (planId, actor) => {
      calls.push({ op: 'startDryRun', actor })
      return real.startDryRun(planId, actor)
    },
    startRun: (planId, input, actor) => {
      calls.push({ op: 'startRun', actor })
      return real.startRun(planId, input, actor)
    },
    startComparison: (input, actor) => {
      calls.push({ op: 'startComparison', actor })
      return real.startComparison(input, actor)
    },
  }
  actions = createAssistantActions({ dataMigration: service, storage: () => storage, mode: () => 'sample' })
  dev = await env('Dev', 'sandbox')
  qa = await env('QA', 'sandbox')
  prod = await env('Production', 'production')
  await storage.agentSettings.set({ enabled: true })
})

describe('data migration gate (R14.2 to R14.4)', () => {
  it('refuses every migration tool while Agent_Access is off', async () => {
    await storage.agentSettings.set({ enabled: false })
    const p = await plan('Seed QA', dev, qa)
    for (const result of [
      await actions.listMigrationPlans(),
      await actions.getMigrationPlan({ planId: p.id }),
      await actions.startMigrationDryRun({ planId: p.id }),
      await actions.startMigrationRun({ planId: p.id }),
      await actions.startDataComparison({ source: 'Dev', target: 'QA', object: { object: 'Account' } }),
    ]) {
      expect(result).toMatchObject({ code: 'agent_access_off' })
    }
    expect(calls).toEqual([])
  })

  it('lists only plans whose source and target are read-only or higher', async () => {
    const visible = await plan('Seed QA', dev, qa)
    await plan('From prod', prod, qa)
    await setLevel(dev, 'read-only')
    await setLevel(qa, 'read-only')
    const result = (await actions.listMigrationPlans()) as { total: number; plans: { id: string; source: string }[] }
    expect(result.total).toBe(1)
    expect(result.plans).toEqual([expect.objectContaining({ id: visible.id, source: 'Dev', target: 'QA' })])
  })

  it('needs non-production on the target to start a run, and read-only for a dry run', async () => {
    const p = await plan('Seed QA', dev, qa)
    await setLevel(dev, 'read-only')
    await setLevel(qa, 'read-only')
    expect(await actions.startMigrationRun({ planId: p.id })).toMatchObject({ code: 'permission_denied' })
    expect(calls).toEqual([])

    await actions.startMigrationDryRun({ planId: p.id })
    await setLevel(qa, 'non-production')
    await actions.startMigrationRun({ planId: p.id })
    expect(calls).toEqual([
      { op: 'startDryRun', actor: 'agent' },
      { op: 'startRun', actor: 'agent' },
    ])
  })

  it('refuses a run into a Production_Environment without calling the service', async () => {
    const p = await plan('Into prod', qa, prod)
    await setLevel(qa, 'full-with-approval')
    await setLevel(prod, 'full-with-approval')
    const result = await actions.startMigrationRun({ planId: p.id })
    expect(result).toMatchObject({ code: 'production_migration_ui_only' })
    expect((result as { error: string }).error).toContain('/data')
    expect(calls).toEqual([])
  })

  it('hides a plan whose Environment is off', async () => {
    const p = await plan('Seed QA', dev, qa)
    await setLevel(dev, 'read-only')
    expect(await actions.getMigrationPlan({ planId: p.id })).toMatchObject({ code: 'not_found' })
    expect(await actions.startDataComparison({ source: 'dev', target: 'QA', object: { object: 'Account' } })).toMatchObject({ code: 'not_found' })
    expect(calls).toEqual([])
  })
})

describe('value-free results (R14.6)', () => {
  it('returns a plan without filter conditions or masking values', async () => {
    const p = await plan('Seed QA', dev, qa)
    await setLevel(dev, 'read-only')
    await setLevel(qa, 'read-only')
    const result = await actions.getMigrationPlan({ planId: p.id })
    expect(result).toMatchObject({
      source: 'Dev',
      target: 'QA',
      plan: { id: p.id, objects: [{ object: 'Account', filtered: true, maskingRules: { Name: 'fixed' } }] },
    })
    const text = JSON.stringify(result)
    expect(text).not.toContain('Acme Secret')
    expect(text).not.toContain(SECRET_MASK)
  })

  it('a start that passes the gate returns the service failure as a plain result', async () => {
    const p = await plan('Seed QA', dev, qa)
    await setLevel(dev, 'read-only')
    await setLevel(qa, 'non-production')
    const result = await actions.startMigrationRun({ planId: p.id })
    expect(result).toMatchObject({ code: expect.any(String), error: expect.any(String) })
    expect(result).not.toHaveProperty('started')
  })
})
