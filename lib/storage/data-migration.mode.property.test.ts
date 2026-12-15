// Feature: bulk-data-migration, Property 27: Mode isolation.
// For all plans, runs, comparisons, and ID_Map entries written in both `cli`
// and `sample` modes, every list and get in mode `m` returns all of the
// records written in mode `m` and no others, in both storage implementations.
//
// Each case opens a fresh backend through agent-contract-harness.ts, applies an
// interleaved sequence of writes in both modes, and checks every mode-scoped
// read against a model of what each mode should hold. Names, targets, org ids,
// objects, and source ids come from small pools shared by both modes, so the
// per-mode uniqueness rules (plan names, one active run per target, ID_Map
// keys) are exercised across modes as well as within one.
//
// **Validates: Requirements 17.4**

import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { IdMapEntry, MigrationPlan } from '../data-migration/types'
import { AGENT_BACKEND_NAMES, openAgentBackend } from './agent-contract-harness'
import { StorageConstraintError } from './errors'
import { MIGRATION_LIST_MAX, type NewEnvironment, type OrgSourceMode, type Storage } from './types'

const MODES: OrgSourceMode[] = ['cli', 'sample']
const PLAN_NAMES = ['Accounts', 'accounts ', 'Contacts']
const OBJECTS = ['Account', 'Contact']
const SOURCE_IDS = ['001a', '001b', '001c']
const TARGET_IDS = ['001A', '001B', '001C']
const SOURCE_ORG = '00D000000000001AAA'
const TARGET_ORG = '00D000000000002AAA'

/** Both backends run the full 100 cases; SQLite (a fresh database file per case) finishes in a few seconds. */
const NUM_RUNS = 100

const modeArb = fc.constantFrom(...MODES)
const pickArb = fc.nat({ max: 9 })

type Action =
  | { type: 'planCreate'; mode: OrgSourceMode; name: number }
  | { type: 'planDelete'; mode: OrgSourceMode; pick: number }
  | { type: 'runCreate'; mode: OrgSourceMode; pick: number; target: number; dry: boolean }
  | { type: 'runFinish'; mode: OrgSourceMode; pick: number }
  | { type: 'comparisonCreate'; mode: OrgSourceMode; pick: number; withPlan: boolean }
  | { type: 'comparisonFinish'; mode: OrgSourceMode; pick: number }
  | { type: 'idMapPut'; mode: OrgSourceMode; object: number; source: number; target: number }
  | { type: 'idMapRollback'; mode: OrgSourceMode; object: number; target: number }

const actionArb: fc.Arbitrary<Action> = fc.oneof(
  fc.record({ type: fc.constant('planCreate' as const), mode: modeArb, name: fc.nat({ max: PLAN_NAMES.length - 1 }) }),
  fc.record({ type: fc.constant('planDelete' as const), mode: modeArb, pick: pickArb }),
  fc.record({
    type: fc.constant('runCreate' as const),
    mode: modeArb,
    pick: pickArb,
    target: fc.nat({ max: 1 }),
    dry: fc.boolean(),
  }),
  fc.record({ type: fc.constant('runFinish' as const), mode: modeArb, pick: pickArb }),
  fc.record({ type: fc.constant('comparisonCreate' as const), mode: modeArb, pick: pickArb, withPlan: fc.boolean() }),
  fc.record({ type: fc.constant('comparisonFinish' as const), mode: modeArb, pick: pickArb }),
  fc.record({
    type: fc.constant('idMapPut' as const),
    mode: modeArb,
    object: fc.nat({ max: OBJECTS.length - 1 }),
    source: fc.nat({ max: SOURCE_IDS.length - 1 }),
    target: fc.nat({ max: TARGET_IDS.length - 1 }),
  }),
  fc.record({
    type: fc.constant('idMapRollback' as const),
    mode: modeArb,
    object: fc.nat({ max: OBJECTS.length - 1 }),
    target: fc.nat({ max: TARGET_IDS.length - 1 }),
  }),
)

/** What the test expects one mode to hold. */
type ModeModel = {
  /** Every plan created in the mode, live or deleted. */
  plans: Map<string, { plan: MigrationPlan; nameKey: string; live: boolean }>
  runs: Map<string, { planId: string; targetEnvId: string; dry: boolean; active: boolean }>
  comparisons: Map<string, { active: boolean }>
  /** Keyed by `${object}|${sourceId}`. */
  idMap: Map<string, { targetId: string; rolledBack: boolean }>
}

function emptyModel(): Record<OrgSourceMode, ModeModel> {
  const one = (): ModeModel => ({ plans: new Map(), runs: new Map(), comparisons: new Map(), idMap: new Map() })
  return { cli: one(), sample: one() }
}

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

function pick<T>(items: readonly T[], index: number): T | undefined {
  return items.length === 0 ? undefined : items[index % items.length]
}

const sorted = (values: Iterable<string>) => [...values].sort()

async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = []
  for await (const item of items) out.push(item)
  return out
}

async function applyAction(
  storage: Storage,
  action: Action,
  model: ModeModel,
  envs: { source: string; targets: [string, string] },
): Promise<void> {
  const mode = action.mode
  switch (action.type) {
    case 'planCreate': {
      const name = PLAN_NAMES[action.name]!
      const nameKey = name.trim().toLowerCase()
      const write = storage.migrationPlans.create({
        mode,
        name,
        sourceEnvId: envs.source,
        targetEnvId: envs.targets[0],
        objects: [],
        options: { skipMigrated: true },
      })
      // Names are unique among live plans of one mode only.
      const taken = [...model.plans.values()].some((p) => p.live && p.nameKey === nameKey)
      if (taken) {
        const error = await write.catch((e: unknown) => e)
        expect(error).toBeInstanceOf(StorageConstraintError)
        expect((error as StorageConstraintError).constraint).toBe('migration_plan_name_taken')
      } else {
        const plan = await write
        expect(plan.mode).toBe(mode)
        model.plans.set(plan.id, { plan, nameKey, live: true })
      }
      return
    }
    case 'planDelete': {
      const row = pick([...model.plans.values()].filter((p) => p.live), action.pick)
      if (!row) return
      await storage.migrationPlans.delete(row.plan.id)
      row.live = false
      return
    }
    case 'runCreate': {
      const row = pick([...model.plans.values()], action.pick)
      if (!row) return
      const targetEnvId = envs.targets[action.target]!
      const result = await storage.migrationRuns.create({
        mode,
        planId: row.plan.id,
        kind: action.dry ? 'dry_run' : 'run',
        planSnapshot: row.plan,
        sourceEnvId: envs.source,
        targetEnvId,
        sourceOrgId: SOURCE_ORG,
        targetOrgId: TARGET_ORG,
        actor: 'user',
      })
      // One active non-dry run per target within one mode only.
      const holder = action.dry
        ? undefined
        : [...model.runs].find(([, r]) => r.active && !r.dry && r.targetEnvId === targetEnvId)
      if (holder) {
        expect(result).toEqual({ ok: false, reason: 'target_busy', runningId: holder[0] })
      } else {
        if (!result.ok) throw new Error(`run refused in ${mode}: ${result.runningId}`)
        expect(result.run.mode).toBe(mode)
        model.runs.set(result.run.id, { planId: row.plan.id, targetEnvId, dry: action.dry, active: true })
      }
      return
    }
    case 'runFinish': {
      const id = pick([...model.runs].filter(([, r]) => r.active).map(([runId]) => runId), action.pick)
      if (!id) return
      const run = await storage.migrationRuns.update(id, { status: 'succeeded' })
      expect(run.mode).toBe(mode)
      model.runs.get(id)!.active = false
      return
    }
    case 'comparisonCreate': {
      const plan = action.withPlan ? pick([...model.plans.values()], action.pick)?.plan : undefined
      const comparison = await storage.dataComparisons.create({
        mode,
        planId: plan?.id ?? null,
        sourceEnvId: envs.source,
        targetEnvId: envs.targets[0],
        spec: { objects: [] },
        actor: 'user',
      })
      expect(comparison.mode).toBe(mode)
      model.comparisons.set(comparison.id, { active: true })
      return
    }
    case 'comparisonFinish': {
      const id = pick([...model.comparisons].filter(([, c]) => c.active).map(([cid]) => cid), action.pick)
      if (!id) return
      const comparison = await storage.dataComparisons.update(id, { status: 'succeeded' })
      expect(comparison.mode).toBe(mode)
      model.comparisons.get(id)!.active = false
      return
    }
    case 'idMapPut': {
      const object = OBJECTS[action.object]!
      const sourceId = SOURCE_IDS[action.source]!
      const targetId = TARGET_IDS[action.target]!
      await storage.idMap.putMany([
        {
          mode,
          sourceOrgId: SOURCE_ORG,
          targetOrgId: TARGET_ORG,
          object,
          sourceId,
          targetId,
          runId: null,
          origin: 'comparison',
        },
      ])
      model.idMap.set(`${object}|${sourceId}`, { targetId, rolledBack: false })
      return
    }
    case 'idMapRollback': {
      const object = OBJECTS[action.object]!
      const targetId = TARGET_IDS[action.target]!
      let expected = 0
      for (const [entryKey, entry] of model.idMap) {
        if (entryKey.startsWith(`${object}|`) && entry.targetId === targetId && !entry.rolledBack) {
          entry.rolledBack = true
          expected += 1
        }
      }
      const changed = await storage.idMap.markRolledBack(
        { mode, targetOrgId: TARGET_ORG, object },
        [targetId],
        new Date(Date.parse('2025-06-01T00:00:00.000Z')).toISOString(),
      )
      expect(changed).toBe(expected)
      return
    }
  }
}

async function checkMode(storage: Storage, mode: OrgSourceMode, m: ModeModel): Promise<void> {
  // Plans: list returns the live plans of the mode; get reads any live plan back in its mode.
  const plans = await storage.migrationPlans.list(mode)
  expect(plans.every((p) => p.mode === mode)).toBe(true)
  expect(sorted(plans.map((p) => p.id))).toEqual(sorted([...m.plans].filter(([, p]) => p.live).map(([id]) => id)))
  for (const [id, row] of m.plans) {
    const got = await storage.migrationPlans.get(id)
    if (row.live) expect(got?.mode).toBe(mode)
    else expect(got).toBeNull()
  }

  // Runs: active list per mode, get, and listForPlan for every plan of the mode.
  const active = await storage.migrationRuns.listActive(mode)
  expect(active.every((r) => r.mode === mode)).toBe(true)
  expect(sorted(active.map((r) => r.id))).toEqual(sorted([...m.runs].filter(([, r]) => r.active).map(([id]) => id)))
  for (const id of m.runs.keys()) {
    expect((await storage.migrationRuns.get(id))?.mode).toBe(mode)
  }
  for (const planId of m.plans.keys()) {
    const runs = await storage.migrationRuns.listForPlan(planId, MIGRATION_LIST_MAX)
    expect(runs.every((r) => r.mode === mode)).toBe(true)
    expect(sorted(runs.map((r) => r.id))).toEqual(
      sorted([...m.runs].filter(([, r]) => r.planId === planId).map(([id]) => id)),
    )
  }

  // Comparisons: full list, active list, and get.
  const comparisons = await storage.dataComparisons.list(mode, MIGRATION_LIST_MAX)
  expect(comparisons.every((c) => c.mode === mode)).toBe(true)
  expect(sorted(comparisons.map((c) => c.id))).toEqual(sorted(m.comparisons.keys()))
  const activeComparisons = await storage.dataComparisons.listActive(mode)
  expect(activeComparisons.every((c) => c.mode === mode)).toBe(true)
  expect(sorted(activeComparisons.map((c) => c.id))).toEqual(
    sorted([...m.comparisons].filter(([, c]) => c.active).map(([id]) => id)),
  )
  for (const id of m.comparisons.keys()) {
    expect((await storage.dataComparisons.get(id))?.mode).toBe(mode)
  }

  // ID_Map: forObject, count, and getMany per object in the mode's scope.
  for (const object of OBJECTS) {
    const scope = { mode, sourceOrgId: SOURCE_ORG, targetOrgId: TARGET_ORG, object }
    const expected = [...m.idMap]
      .filter(([entryKey, e]) => entryKey.startsWith(`${object}|`) && !e.rolledBack)
      .map(([entryKey, e]) => ({ sourceId: entryKey.slice(object.length + 1), targetId: e.targetId }))
      .sort((a, b) => (a.sourceId < b.sourceId ? -1 : 1))
    const pair = (e: IdMapEntry) => ({ sourceId: e.sourceId, targetId: e.targetId })

    const streamed = await collect(storage.idMap.forObject(scope))
    expect(streamed.every((e) => e.mode === mode)).toBe(true)
    expect(streamed.map(pair)).toEqual(expected)
    expect(await storage.idMap.count(scope)).toBe(expected.length)

    const found = await storage.idMap.getMany(scope, SOURCE_IDS)
    expect([...found.values()].every((e) => e.mode === mode)).toBe(true)
    expect([...found.values()].map(pair)).toEqual(expected)
  }
}

describe.each(AGENT_BACKEND_NAMES)('%s data migration mode isolation (Property 27)', (name) => {
  it('returns, per mode, all of the records written in that mode and no others', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(actionArb, { minLength: 0, maxLength: 30 }), async (actions) => {
        const backend = openAgentBackend(name)
        const { storage, clock } = backend
        const model = emptyModel()
        try {
          const source = (await storage.environments.create(envInput('Dev'))).id
          const targets: [string, string] = [
            (await storage.environments.create(envInput('QA'))).id,
            (await storage.environments.create(envInput('UAT'))).id,
          ]
          for (const action of actions) {
            clock.advance(1000)
            await applyAction(storage, action, model[action.mode], { source, targets })
          }

          for (const mode of MODES) await checkMode(storage, mode, model[mode])

          // Unscoped active lists are the union of both modes.
          const allActiveRuns = (await storage.migrationRuns.listActive()).map((r) => r.id)
          expect(sorted(allActiveRuns)).toEqual(
            sorted(MODES.flatMap((mode) => [...model[mode].runs].filter(([, r]) => r.active).map(([id]) => id))),
          )
          const allActiveComparisons = (await storage.dataComparisons.listActive()).map((c) => c.id)
          expect(sorted(allActiveComparisons)).toEqual(
            sorted(MODES.flatMap((mode) => [...model[mode].comparisons].filter(([, c]) => c.active).map(([id]) => id))),
          )
        } finally {
          backend.dispose()
        }
      }),
      { numRuns: NUM_RUNS },
    )
  }, 300_000)
})
