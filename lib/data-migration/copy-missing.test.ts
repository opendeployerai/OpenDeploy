import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { MemoryStorage } from '../storage/memory'
import type { NewEnvironment } from '../storage/types'
import type { ComparisonResultLine } from './compare'
import {
  COPY_MISSING_FRESHNESS_MS,
  copyMissingLine,
  type CopyMissingDeps,
  isComparisonFresh,
  selectCopyMissing,
  startCopyMissing,
} from './copy-missing'
import type { ComparisonCategory, ComparisonObjectSpec, MatchKey, MigrationPlan, PlanObject } from './types'

const SOURCE_ORG = '00D000000000001AAA'
const TARGET_ORG = '00D000000000002AAA'
const EXTERNAL: MatchKey = { kind: 'external_id', field: 'Legacy_Id__c' }
const ID_MAP: MatchKey = { kind: 'id_map' }

function result(category: ComparisonCategory, sourceId: string | null, targetId: string | null): ComparisonResultLine {
  return { key: sourceId ?? targetId ?? '', category, sourceId, targetId, fields: [], notComparable: [] }
}

function planObject(object: string): PlanObject {
  return {
    object,
    fields: ['Name'],
    filter: { condition: null, limit: null },
    operation: { kind: 'insert' },
    lookupRules: {},
    maskingRules: {},
  }
}

function spec(object: string, matchKey: MatchKey): ComparisonObjectSpec {
  return { object, comparedFields: ['Name'], sourceFilter: { condition: null, limit: null }, targetFilter: null, matchKey }
}

describe('copyMissingLine', () => {
  it('copies only in source records and pairs matched records of non-ID_Map keys', () => {
    expect(copyMissingLine(result('only_in_source', 's1', null), EXTERNAL)).toEqual({ kind: 'copy', sourceId: 's1' })
    expect(copyMissingLine(result('identical', 's2', 't2'), EXTERNAL)).toEqual({ kind: 'pair', sourceId: 's2', targetId: 't2' })
    expect(copyMissingLine(result('different', 's3', 't3'), { kind: 'composite', fields: ['Name'] })).toEqual({
      kind: 'pair',
      sourceId: 's3',
      targetId: 't3',
    })
  })

  it('ignores records only in the target, duplicate keys, and ID_Map matches', () => {
    expect(copyMissingLine(result('only_in_target', null, 't1'), EXTERNAL)).toBeNull()
    expect(copyMissingLine(result('duplicate_key', null, null), EXTERNAL)).toBeNull()
    expect(copyMissingLine(result('identical', 's2', 't2'), ID_MAP)).toBeNull()
    expect(copyMissingLine(result('only_in_source', 's1', null), ID_MAP)).toEqual({ kind: 'copy', sourceId: 's1' })
  })
})

describe('isComparisonFresh', () => {
  const finishedAt = '2026-01-01T00:00:00.000Z'
  const at = (ms: number) => new Date(Date.parse(finishedAt) + ms)

  it('is fresh up to 24 hours after a successful finish', () => {
    expect(isComparisonFresh({ status: 'succeeded', finishedAt }, at(0))).toBe(true)
    expect(isComparisonFresh({ status: 'succeeded', finishedAt }, at(COPY_MISSING_FRESHNESS_MS))).toBe(true)
    expect(isComparisonFresh({ status: 'succeeded', finishedAt }, at(COPY_MISSING_FRESHNESS_MS + 1))).toBe(false)
  })

  it('is never fresh for an unfinished or failed comparison', () => {
    expect(isComparisonFresh({ status: 'running', finishedAt: null }, at(0))).toBe(false)
    expect(isComparisonFresh({ status: 'failed', finishedAt }, at(0))).toBe(false)
  })
})

describe('selectCopyMissing', () => {
  it('collects copy sets per Plan_Object by plan name and pairs for every compared object', () => {
    const plan = { objects: [planObject('Account'), planObject('Contact')] }
    const selection = selectCopyMissing(plan, [
      {
        object: 'account',
        matchKey: EXTERNAL,
        lines: [result('only_in_source', 'a1', null), result('identical', 'a2', 'ta2'), result('only_in_source', 'a1', null)],
      },
      { object: 'Contact', matchKey: ID_MAP, lines: [result('identical', 'c1', 'tc1'), result('only_in_target', null, 'tc9')] },
      { object: 'Lead', matchKey: EXTERNAL, lines: [result('only_in_source', 'l1', null), result('different', 'l2', 'tl2')] },
    ])
    expect(selection.onlySourceIds).toEqual({ Account: ['a1'] })
    expect(selection.pairs).toEqual([
      { object: 'account', sourceId: 'a2', targetId: 'ta2' },
      { object: 'Lead', sourceId: 'l2', targetId: 'tl2' },
    ])
  })
})

describe('startCopyMissing', () => {
  let dataDir: string
  let storage: MemoryStorage
  let now: Date
  let plan: MigrationPlan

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

  function deps(): CopyMissingDeps {
    return { storage, dataDir, now: () => now }
  }

  const input = (comparisonId: string) => ({ comparisonId, sourceOrgId: SOURCE_ORG, targetOrgId: TARGET_ORG, actor: 'user' as const })

  async function finishedComparison(objects: { spec: ComparisonObjectSpec; lines: ComparisonResultLine[] }[], planId: string | null = plan.id) {
    const created = await storage.dataComparisons.create({
      mode: 'cli',
      planId,
      sourceEnvId: plan.sourceEnvId,
      targetEnvId: plan.targetEnvId,
      spec: { objects: objects.map((o) => o.spec) },
      actor: 'user',
    })
    const dir = path.join(dataDir, 'comparisons', created.id, 'results')
    mkdirSync(dir, { recursive: true })
    for (const [i, o] of objects.entries()) {
      writeFileSync(path.join(dir, `${i}.jsonl`), o.lines.map((l) => `${JSON.stringify(l)}\n`).join(''))
    }
    return storage.dataComparisons.update(created.id, { status: 'succeeded', stage: 'finish' })
  }

  beforeEach(async () => {
    dataDir = mkdtempSync(path.join(tmpdir(), 'copy-missing-'))
    now = new Date('2026-01-01T00:00:00.000Z')
    storage = new MemoryStorage({ now: () => now })
    const source = (await storage.environments.create(envInput('Dev'))).id
    const target = (await storage.environments.create(envInput('QA'))).id
    plan = await storage.migrationPlans.create({
      mode: 'cli',
      name: 'Accounts',
      sourceEnvId: source,
      targetEnvId: target,
      objects: [planObject('Account'), planObject('Contact')],
      options: { skipMigrated: true },
    })
  })

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true })
  })

  it('writes matched pairs to the ID_Map and creates a copy_missing run with the only in source ids', async () => {
    const comparison = await finishedComparison([
      {
        spec: spec('Account', EXTERNAL),
        lines: [
          result('only_in_source', 'a1', null),
          result('identical', 'a2', 'ta2'),
          result('different', 'a3', 'ta3'),
          result('only_in_target', null, 'ta9'),
          result('duplicate_key', null, null),
        ],
      },
      { spec: spec('Contact', ID_MAP), lines: [result('only_in_source', 'c1', null), result('identical', 'c2', 'tc2')] },
    ])
    now = new Date(now.getTime() + 60_000)

    const started = await startCopyMissing(input(comparison.id), deps())
    expect(started.ok).toBe(true)
    if (!started.ok) return
    const { run, pairsWritten } = started.value
    expect(run).toMatchObject({
      kind: 'copy_missing',
      status: 'pending',
      planId: plan.id,
      comparisonId: comparison.id,
      onlySourceIds: { Account: ['a1'], Contact: ['c1'] },
      sourceOrgId: SOURCE_ORG,
      targetOrgId: TARGET_ORG,
      actor: 'user',
    })
    expect(run.planSnapshot).toEqual(plan)
    expect(pairsWritten).toBe(2)

    const scope = { mode: 'cli' as const, sourceOrgId: SOURCE_ORG, targetOrgId: TARGET_ORG, object: 'Account' }
    const entries = await storage.idMap.getMany(scope, ['a1', 'a2', 'a3'])
    expect([...entries.keys()].sort()).toEqual(['a2', 'a3'])
    expect(entries.get('a2')).toMatchObject({ targetId: 'ta2', origin: 'comparison', runId: null })
    expect(await storage.idMap.count({ ...scope, object: 'Contact' })).toBe(0)
  })

  it('keeps an existing ID_Map entry with the same target id', async () => {
    const parent = await storage.migrationRuns.create({
      mode: 'cli',
      planId: plan.id,
      kind: 'run',
      planSnapshot: plan,
      sourceEnvId: plan.sourceEnvId,
      targetEnvId: plan.targetEnvId,
      sourceOrgId: SOURCE_ORG,
      targetOrgId: TARGET_ORG,
      actor: 'user',
      status: 'succeeded',
    })
    if (!parent.ok) throw new Error('run refused')
    const scope = { mode: 'cli' as const, sourceOrgId: SOURCE_ORG, targetOrgId: TARGET_ORG, object: 'Account' }
    await storage.idMap.putMany([{ ...scope, sourceId: 'a2', targetId: 'ta2', runId: parent.run.id, origin: 'run' }])
    const comparison = await finishedComparison([
      { spec: spec('Account', EXTERNAL), lines: [result('only_in_source', 'a1', null), result('identical', 'a2', 'ta2')] },
    ])

    const started = await startCopyMissing(input(comparison.id), deps())
    expect(started.ok && started.value.pairsWritten).toBe(0)
    expect((await storage.idMap.getMany(scope, ['a2'])).get('a2')).toMatchObject({ origin: 'run', runId: parent.run.id })
  })

  it('requires a new comparison more than 24 hours after it finished', async () => {
    const comparison = await finishedComparison([{ spec: spec('Account', EXTERNAL), lines: [result('only_in_source', 'a1', null)] }])
    now = new Date(now.getTime() + COPY_MISSING_FRESHNESS_MS + 1)
    const started = await startCopyMissing(input(comparison.id), deps())
    expect(started).toMatchObject({ ok: false, error: { code: 'comparison_stale' } })
    expect(await storage.migrationRuns.listForPlan(plan.id)).toEqual([])
  })

  it('refuses a comparison without only in source records and writes nothing', async () => {
    const comparison = await finishedComparison([
      { spec: spec('Account', EXTERNAL), lines: [result('identical', 'a2', 'ta2'), result('only_in_target', null, 'ta9')] },
    ])
    const started = await startCopyMissing(input(comparison.id), deps())
    expect(started).toMatchObject({ ok: false, error: { code: 'nothing_to_copy' } })
    const scope = { mode: 'cli' as const, sourceOrgId: SOURCE_ORG, targetOrgId: TARGET_ORG, object: 'Account' }
    expect(await storage.idMap.count(scope)).toBe(0)
  })

  it('refuses a missing, unfinished, or plan-less comparison', async () => {
    expect(await startCopyMissing(input('missing'), deps())).toMatchObject({ ok: false, error: { code: 'not_found' } })
    const running = await storage.dataComparisons.create({
      mode: 'cli',
      planId: plan.id,
      sourceEnvId: plan.sourceEnvId,
      targetEnvId: plan.targetEnvId,
      spec: { objects: [spec('Account', EXTERNAL)] },
      actor: 'user',
    })
    expect(await startCopyMissing(input(running.id), deps())).toMatchObject({ ok: false, error: { code: 'not_found' } })
    const planless = await finishedComparison([{ spec: spec('Account', EXTERNAL), lines: [result('only_in_source', 'a1', null)] }], null)
    expect(await startCopyMissing(input(planless.id), deps())).toMatchObject({ ok: false, error: { code: 'not_found' } })
  })

  it('refuses while another run holds the target and leaves the ID_Map unchanged', async () => {
    const other = await storage.migrationRuns.create({
      mode: 'cli',
      planId: plan.id,
      kind: 'run',
      planSnapshot: plan,
      sourceEnvId: plan.sourceEnvId,
      targetEnvId: plan.targetEnvId,
      sourceOrgId: SOURCE_ORG,
      targetOrgId: TARGET_ORG,
      actor: 'user',
    })
    if (!other.ok) throw new Error('run refused')
    const comparison = await finishedComparison([
      { spec: spec('Account', EXTERNAL), lines: [result('only_in_source', 'a1', null), result('identical', 'a2', 'ta2')] },
    ])
    const started = await startCopyMissing(input(comparison.id), deps())
    expect(started).toMatchObject({ ok: false, error: { code: 'target_busy' } })
    if (!started.ok) expect(started.error.message).toContain(other.run.id)
    const scope = { mode: 'cli' as const, sourceOrgId: SOURCE_ORG, targetOrgId: TARGET_ORG, object: 'Account' }
    expect(await storage.idMap.count(scope)).toBe(0)
  })
})
