/**
 * Property 17: Skip migrated records.
 *
 * **Validates: Requirements 11.2, 11.3, 11.4**
 *
 * For all source rows, ID_Map entries (some rolled back, some for other org
 * pairs or objects), and sets of existing target ids, with skip on, the
 * skipped rows are exactly those whose source id has an entry for the same
 * source org, target org, and object that is not rolled back and whose target
 * id exists. The skipped rows' entries are available for lookup rewriting.
 * With skip off, no row is skipped.
 *
 * Level: the decision itself, built from the real parts the run stages use
 * at the start of a run. MemoryStorage holds the stored entries (its
 * `forObject` scope applies the org pair, object, and rolled-back filter), a
 * real SQLite ScratchIndex applies the "target record still exists" filter
 * (`addIds('target', ...)` + `mapEntriesMissingFrom('target')`), and
 * `transformRow` makes the skip and rewrite decisions. `seedWorkingIdMap`
 * below mirrors `openWorkingIdMap` in run-stages.ts for a run that has not
 * written entries yet; it does not import it (that function is private).
 * Each iteration opens one ScratchIndex file, so the run count is 100.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MemoryStorage } from '../storage/memory'
import type { ScratchIndex } from '../storage/scratch-index-types'
import { openScratchIndex } from '../storage/sqlite/scratch-index'
import type { FieldInfo } from './describe'
import type { Edge } from './graph'
import { buildTransformContext, transformRow, type IdMapLookup, type TransformResult } from './transform'

const RUNS = { numRuns: 100 }

const MODE = 'sample' as const
const SOURCE_ORG = '00D000000000001AAA'
const TARGET_ORG = '00D000000000002AAA'
const OTHER_SOURCE_ORG = '00D000000000003AAA'
const OTHER_TARGET_ORG = '00D000000000004AAA'

/** Plan_Objects in Load_Order: Contact.AccountId is an In_Plan_Lookup to Account. */
const LOAD_ORDER = ['Account', 'Contact'] as const
const ACCOUNT_IDS = ['001A', '001B', '001C', '001D', '001E'] as const
const CONTACT_IDS = ['003A', '003B', '003C', '003D', '003E'] as const
const POOL: Record<string, readonly string[]> = { Account: ACCOUNT_IDS, Contact: CONTACT_IDS }

type StoredEntry = {
  sourceOrgId: string
  targetOrgId: string
  object: string
  sourceId: string
  targetId: string
  rolledBack: boolean
}

function fieldInfo(name: string, type: string, nillable: boolean): FieldInfo {
  return {
    name,
    type,
    length: type === 'reference' ? 18 : 80,
    createable: true,
    updateable: true,
    nillable,
    externalId: false,
    referenceTo: [],
    relationshipOrder: null,
  }
}

const entryShape = fc
  .record({
    sourceOrgId: fc.constantFrom(SOURCE_ORG, SOURCE_ORG, SOURCE_ORG, OTHER_SOURCE_ORG),
    targetOrgId: fc.constantFrom(TARGET_ORG, TARGET_ORG, TARGET_ORG, OTHER_TARGET_ORG),
    // Lead is not in the plan; its entries may reuse plan ids and must never count.
    object: fc.constantFrom('Account', 'Contact', 'Lead'),
    rolledBack: fc.boolean(),
  })
  .chain((e) =>
    fc.constantFrom(...(POOL[e.object] ?? [...ACCOUNT_IDS, ...CONTACT_IDS])).map((sourceId) => ({ ...e, sourceId })),
  )

const scenario = fc
  .record({
    // One entry per storage key; each gets a unique target id below.
    shapes: fc.uniqueArray(entryShape, {
      maxLength: 24,
      selector: (e) => `${e.sourceOrgId}|${e.targetOrgId}|${e.object}|${e.sourceId}`,
    }),
    accounts: fc.uniqueArray(fc.constantFrom(...ACCOUNT_IDS), { maxLength: ACCOUNT_IDS.length }),
    contacts: fc.uniqueArray(
      fc.record({ id: fc.constantFrom(...CONTACT_IDS), accountId: fc.constantFrom('', ...ACCOUNT_IDS) }),
      { maxLength: CONTACT_IDS.length, selector: (c) => c.id },
    ),
    existsSeed: fc.array(fc.boolean(), { minLength: 24, maxLength: 24 }),
  })
  .map(({ shapes, accounts, contacts, existsSeed }) => {
    const entries: StoredEntry[] = shapes.map((s, i) => ({ ...s, targetId: `T${String(i).padStart(3, '0')}` }))
    // Some target ids still exist, plus ids that no entry points at.
    const existing = [...entries.filter((_, i) => existsSeed[i]).map((e) => e.targetId), 'T900', 'T901']
    return { entries, existing, accounts, contacts }
  })

/** Stores the entries, then rolls back the flagged ones the way Rollback_Run does (by target id). */
async function storeEntries(storage: MemoryStorage, entries: readonly StoredEntry[]): Promise<void> {
  await storage.idMap.putMany(
    entries.map((e) => ({
      mode: MODE,
      sourceOrgId: e.sourceOrgId,
      targetOrgId: e.targetOrgId,
      object: e.object,
      sourceId: e.sourceId,
      targetId: e.targetId,
      runId: 'R-earlier',
      origin: 'run' as const,
    })),
  )
  for (const e of entries.filter((x) => x.rolledBack)) {
    await storage.idMap.markRolledBack({ mode: MODE, targetOrgId: e.targetOrgId, object: e.object }, [e.targetId], '2026-01-01T00:00:00.000Z')
  }
}

/**
 * The working ID_Map at the start of a run with skip on: stored entries of the
 * plan's objects for this org pair, minus those whose target id is not in the
 * target-id export.
 */
async function seedWorkingIdMap(storage: MemoryStorage, index: ScratchIndex, existing: readonly string[]): Promise<IdMapLookup> {
  for (const object of LOAD_ORDER) {
    const scope = { mode: MODE, sourceOrgId: SOURCE_ORG, targetOrgId: TARGET_ORG, object }
    if ((await storage.idMap.count(scope)) === 0) continue
    const entries = async function* () {
      for await (const entry of storage.idMap.forObject(scope)) yield { sourceId: entry.sourceId, targetId: entry.targetId }
    }
    await index.insertMap(entries())
  }
  await index.addIds('target', existing)
  const invalid = new Set<string>()
  for (const entry of index.mapEntriesMissingFrom('target')) invalid.add(entry.sourceId)
  return (_object, sourceId) => (sourceId === '' || invalid.has(sourceId) ? null : index.lookupMap(sourceId))
}

function transformAll(lookup: IdMapLookup, skipMigrated: boolean, accounts: readonly string[], contacts: readonly { id: string; accountId: string }[]) {
  const edges: Edge[] = [{ from: 'Contact', field: 'AccountId', to: 'Account', deferrable: true }]
  const common = { maskingRules: {}, lookupRules: {}, edges, deferred: [], skipMigrated, idMap: lookup, random: () => 0.5 }
  const accountCtx = buildTransformContext({
    ...common,
    object: 'Account',
    fields: ['Id', 'Name'],
    targetFields: [fieldInfo('Name', 'string', false)],
  })
  const contactCtx = buildTransformContext({
    ...common,
    object: 'Contact',
    fields: ['Id', 'LastName', 'AccountId'],
    targetFields: [fieldInfo('LastName', 'string', false), fieldInfo('AccountId', 'reference', true)],
  })
  return {
    accounts: accounts.map((id) => transformRow(accountCtx, { Id: id, Name: `Acme ${id}` })),
    contacts: contacts.map((c) => transformRow(contactCtx, { Id: c.id, LastName: `Doe ${c.id}`, AccountId: c.accountId })),
  }
}

const skippedIds = (results: readonly TransformResult[]) => results.filter((r) => r.status === 'skipped').map((r) => r.sourceId)

let dir: string
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'od-skip-migrated-'))
})
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('Property 17: Skip migrated records', () => {
  it('skips exactly the rows with a valid entry, rewrites lookups through them, and skips nothing when off', async () => {
    let iteration = 0
    await fc.assert(
      fc.asyncProperty(scenario, async ({ entries, existing, accounts, contacts }) => {
        const storage = new MemoryStorage()
        await storeEntries(storage, entries)
        const index = openScratchIndex(join(dir, `index-${iteration++}.db`))
        try {
          const lookup = await seedWorkingIdMap(storage, index, existing)

          // Oracle: same org pair and object, not rolled back, target still exists.
          const exists = new Set(existing)
          const valid = (object: string, sourceId: string) =>
            entries.find(
              (e) =>
                e.sourceOrgId === SOURCE_ORG &&
                e.targetOrgId === TARGET_ORG &&
                e.object === object &&
                e.sourceId === sourceId &&
                !e.rolledBack &&
                exists.has(e.targetId),
            )?.targetId

          const on = transformAll(lookup, true, accounts, contacts)
          expect(skippedIds(on.accounts)).toEqual(accounts.filter((id) => valid('Account', id)))
          expect(skippedIds(on.contacts)).toEqual(contacts.filter((c) => valid('Contact', c.id)).map((c) => c.id))

          for (const r of [...on.accounts, ...on.contacts]) {
            if (r.status !== 'skipped') continue
            const object = r.sourceId.startsWith('001') ? 'Account' : 'Contact'
            expect(r.targetId).toBe(valid(object, r.sourceId))
          }

          // Lookups to Accounts (skipped or not in this run) rewrite through valid entries only.
          contacts.forEach((c, i) => {
            const r = on.contacts[i]!
            if (r.status !== 'ok') {
              expect(r.status).toBe('skipped')
              return
            }
            expect(r.values[1]).toBe((c.accountId && valid('Account', c.accountId)) || '')
          })
          // A Contact referencing a skipped Account gets that Account's target id.
          const skippedAccounts = new Map(
            on.accounts.flatMap((r) => (r.status === 'skipped' ? [[r.sourceId, r.targetId] as const] : [])),
          )
          contacts.forEach((c, i) => {
            const r = on.contacts[i]!
            if (r.status === 'ok' && skippedAccounts.has(c.accountId)) expect(r.values[1]).toBe(skippedAccounts.get(c.accountId))
          })

          const off = transformAll(lookup, false, accounts, contacts)
          expect([...off.accounts, ...off.contacts].every((r) => r.status !== 'skipped')).toBe(true)
        } finally {
          index.close()
        }
      }),
      RUNS,
    )
  })
})
