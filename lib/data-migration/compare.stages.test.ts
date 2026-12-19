import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { MemoryStorage } from '../storage/memory'
import { openScratchIndex } from '../storage/sqlite/scratch-index'
import {
  COMPARISON_CSV_HEADER,
  type ComparisonContext,
  type ComparisonDeps,
  type ComparisonResultLine,
  exportComparisonCsv,
  offeredComparedFields,
  readComparisonDifferences,
  runComparison,
} from './compare'
import { parseCsv } from './csv'
import { fieldSelection } from './describe'
import { createJobWaiter } from './executor'
import { SampleDataGateway } from './sample-data-gateway'
import type { ComparisonObjectSpec, MatchKey } from './types'

const PROD = 'sample-prod@opendeploy.sample'
const DEV = 'sample-dev@opendeploy.sample'
const CONTEXT: ComparisonContext = {
  source: { org: PROD, orgId: '00D000000000001AAA' },
  target: { org: DEV, orgId: '00D000000000002AAA' },
}

let dataDir: string
let storage: MemoryStorage
let gateway: SampleDataGateway

beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), 'compare-stages-'))
  storage = new MemoryStorage()
  gateway = new SampleDataGateway()
})

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true })
})

function deps(overrides: Partial<ComparisonDeps> = {}): ComparisonDeps {
  return {
    gateway,
    storage,
    waiter: createJobWaiter({ gateway: () => gateway, storage: () => storage, sleep: async () => {} }),
    openIndex: openScratchIndex,
    dataDir,
    ...overrides,
  }
}

function objectSpec(object: string, matchKey: MatchKey, comparedFields: string[], extra: Partial<ComparisonObjectSpec> = {}) {
  return {
    object,
    comparedFields,
    sourceFilter: { condition: null, limit: null },
    targetFilter: null,
    matchKey,
    ...extra,
  } satisfies ComparisonObjectSpec
}

async function createComparison(objects: ComparisonObjectSpec[]) {
  return storage.dataComparisons.create({
    mode: 'sample',
    planId: null,
    sourceEnvId: 'env-prod',
    targetEnvId: 'env-dev',
    spec: { objects },
    actor: 'user',
  })
}

function resultLines(comparisonId: string, index: number): ComparisonResultLine[] {
  const file = path.join(dataDir, 'comparisons', comparisonId, 'results', `${index}.jsonl`)
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as ComparisonResultLine)
}

/** ID_Map entries for Account between prod and dev, matched on Legacy_Id__c. */
async function mapAccounts(): Promise<number> {
  const devByLegacy = new Map(gateway.records(DEV, 'Account').map((r) => [r.Legacy_Id__c, r.Id]))
  const entries = gateway
    .records(PROD, 'Account')
    .filter((r) => devByLegacy.has(r.Legacy_Id__c))
    .map((r) => ({
      mode: 'sample' as const,
      sourceOrgId: CONTEXT.source.orgId,
      targetOrgId: CONTEXT.target.orgId,
      object: 'Account',
      sourceId: r.Id,
      targetId: devByLegacy.get(r.Legacy_Id__c) as string,
      runId: null,
      origin: 'comparison' as const,
    }))
  await storage.idMap.putMany(entries)
  return entries.length
}

const CONTACT_FIELDS = ['FirstName', 'LastName', 'Email', 'Phone']

describe('runComparison', () => {
  it('categorizes every key by External_Id_Field and stores the counts', async () => {
    const c = await createComparison([objectSpec('Contact', { kind: 'external_id', field: 'Legacy_Id__c' }, CONTACT_FIELDS)])
    const done = await runComparison(c.id, CONTEXT, deps())

    expect(done.status).toBe('succeeded')
    expect(done.stage).toBe('finish')
    expect(done.finishedAt).not.toBeNull()
    // dev misses base records 0, 5, 10, 15, 20, changes the Email of 1, 6, 11, 16, 21, and has one extra contact.
    expect(done.counts).toEqual({
      Contact: { only_in_source: 5, only_in_target: 1, identical: 14, different: 5, duplicate_key: 0 },
    })
    expect(done.jobs).toHaveLength(2)
    expect(done.jobs.every((j) => j.op === 'export' && j.state === 'done')).toBe(true)

    const lines = resultLines(c.id, 0)
    expect(lines).toHaveLength(25)
    const different = lines.filter((l) => l.category === 'different')
    expect(different.every((l) => l.fields.join() === 'Email' && l.sourceId && l.targetId)).toBe(true)
    // The ScratchIndex and the export files are gone once the comparison finishes.
    const ws = path.join(dataDir, 'comparisons', c.id)
    expect(() => readFileSync(path.join(ws, 'index.db'))).toThrow()
    expect(() => readFileSync(path.join(ws, 'export', '0-src.csv'))).toThrow()
  })

  it('reads the describes of the prepare stage from the orgs, not stored copies (org-metadata-cache R5.1)', async () => {
    const describe = vi.spyOn(gateway, 'describe')
    const c = await createComparison([objectSpec('Contact', { kind: 'external_id', field: 'Legacy_Id__c' }, CONTACT_FIELDS)])
    const done = await runComparison(c.id, CONTEXT, deps())

    expect(done.status).toBe('succeeded')
    expect(describe.mock.calls.map(([org, object]) => `${org}:${object}`)).toEqual(
      expect.arrayContaining([`${PROD}:Contact`, `${DEV}:Contact`]),
    )
    for (const call of describe.mock.calls) expect(call[2]).toEqual({ refresh: true })
  })

  it('puts keys that occur more than once in the duplicate key category without comparing them', async () => {
    const c = await createComparison([objectSpec('Contact', { kind: 'composite', fields: ['FirstName'] }, CONTACT_FIELDS)])
    const done = await runComparison(c.id, CONTEXT, deps())

    // Every one of the 12 first names occurs twice in prod; dev's extra contact is "Sample".
    expect(done.counts?.Contact).toEqual({
      only_in_source: 0,
      only_in_target: 1,
      identical: 0,
      different: 0,
      duplicate_key: 12,
    })
    const dups = resultLines(c.id, 0).filter((l) => l.category === 'duplicate_key')
    expect(dups.every((l) => l.sourceCount === 2 && l.sourceId === null && l.targetId === null)).toBe(true)
  })

  it('matches through the ID_Map and keys unmapped source records as only in source', async () => {
    await mapAccounts()
    const c = await createComparison([objectSpec('Account', { kind: 'id_map' }, ['Name', 'Phone'])])
    const done = await runComparison(c.id, CONTEXT, deps())

    expect(done.counts?.Account).toEqual({
      only_in_source: 3,
      only_in_target: 1,
      identical: 6,
      different: 3,
      duplicate_key: 0,
    })
    const unmapped = resultLines(c.id, 0).filter((l) => l.category === 'only_in_source')
    expect(unmapped.every((l) => l.key === '' && l.targetId === null)).toBe(true)
  })

  it('translates lookups through the ID_Map and marks untranslatable ones as not comparable', async () => {
    await mapAccounts()
    const fields = [...CONTACT_FIELDS, 'AccountId']
    const c = await createComparison([objectSpec('Contact', { kind: 'external_id', field: 'Legacy_Id__c' }, fields)])
    const done = await runComparison(c.id, CONTEXT, deps())

    // Translated AccountIds equal the dev AccountIds, so the categories match the comparison without the lookup.
    expect(done.counts?.Contact).toEqual({
      only_in_source: 5,
      only_in_target: 1,
      identical: 14,
      different: 5,
      duplicate_key: 0,
    })
    const matched = resultLines(c.id, 0).filter((l) => l.category === 'identical' || l.category === 'different')
    expect(matched.some((l) => l.fields.includes('AccountId'))).toBe(false)
    // Contacts of accounts dev does not have (accounts 0, 5, 10) cannot be translated.
    const notComparable = matched.filter((l) => l.notComparable.includes('AccountId'))
    expect(notComparable.length).toBeGreaterThan(0)
  })

  it('applies a fixed Lookup_Rule before comparing', async () => {
    const owner = gateway.records(DEV, 'Contact')[0].OwnerId
    const c = await createComparison([
      objectSpec('Contact', { kind: 'external_id', field: 'Legacy_Id__c' }, [...CONTACT_FIELDS, 'OwnerId']),
    ])
    const done = await runComparison(c.id, { ...CONTEXT, lookupRules: { Contact: { OwnerId: { kind: 'fixed', targetId: owner } } } }, deps())
    expect(done.counts?.Contact.identical).toBe(14)
    expect(done.counts?.Contact.different).toBe(5)
  })

  it('uses the target filter in the target org when one is given', async () => {
    const c = await createComparison([
      objectSpec('Contact', { kind: 'external_id', field: 'Legacy_Id__c' }, CONTACT_FIELDS, {
        targetFilter: { condition: "LastName = 'Nobody'", limit: null },
      }),
    ])
    const done = await runComparison(c.id, CONTEXT, deps())
    expect(done.counts?.Contact).toEqual({
      only_in_source: 24,
      only_in_target: 0,
      identical: 0,
      different: 0,
      duplicate_key: 0,
    })
  })

  it('fails with a message when a field is not in the describe', async () => {
    const c = await createComparison([objectSpec('Contact', { kind: 'external_id', field: 'Legacy_Id__c' }, ['Nope__c'])])
    const done = await runComparison(c.id, CONTEXT, deps())
    expect(done.status).toBe('failed')
    expect(done.errorMessage).toContain('Nope__c')
  })

  it('resumes from the stored export jobs after a restart', async () => {
    gateway.setWaitsBeforeDone(1)
    const c = await createComparison([objectSpec('Contact', { kind: 'external_id', field: 'Legacy_Id__c' }, CONTACT_FIELDS)])
    const startExport = vi.spyOn(gateway, 'startExport')

    const detachedWaiter = createJobWaiter({
      gateway: () => gateway,
      storage: () => storage,
      sleep: async () => {},
      shouldContinue: () => false,
    })
    const first = await runComparison(c.id, CONTEXT, deps({ waiter: detachedWaiter }))
    expect(first.status).toBe('running')
    expect(first.jobs.map((j) => j.state)).toEqual(['running', 'running'])
    expect(startExport).toHaveBeenCalledTimes(2)

    const done = await runComparison(c.id, CONTEXT, deps())
    expect(done.status).toBe('succeeded')
    expect(startExport).toHaveBeenCalledTimes(2)
    expect(done.jobs.map((j) => j.jobId)).toEqual(first.jobs.map((j) => j.jobId))
    expect(done.counts?.Contact.identical).toBe(14)
  })

  it('stops with status canceled when the signal aborts', async () => {
    const c = await createComparison([objectSpec('Contact', { kind: 'external_id', field: 'Legacy_Id__c' }, CONTACT_FIELDS)])
    const controller = new AbortController()
    controller.abort()
    const done = await runComparison(c.id, CONTEXT, deps({ signal: controller.signal }))
    expect(done.status).toBe('canceled')
  })
})

describe('exportComparisonCsv and readComparisonDifferences', () => {
  it('writes one CSV row per record key and pages the differences', async () => {
    const c = await createComparison([objectSpec('Contact', { kind: 'external_id', field: 'Legacy_Id__c' }, CONTACT_FIELDS)])
    await runComparison(c.id, CONTEXT, deps())

    const exported = await exportComparisonCsv({ storage, dataDir }, c.id)
    if (!exported.ok) throw new Error(exported.error.message)
    const rows = parseCsv(readFileSync(exported.value.path, 'utf8'))
    expect(rows[0]).toEqual([...COMPARISON_CSV_HEADER])
    expect(rows).toHaveLength(1 + 25)
    expect(exported.value.rows).toBe(25)
    const different = rows.filter((r) => r[2] === 'different')
    expect(different).toHaveLength(5)
    expect(different.every((r) => r[0] === 'Contact' && r[3] !== '' && r[4] !== '' && r[5] === 'Email')).toBe(true)

    const page = await readComparisonDifferences({ storage, dataDir }, c.id, 'Contact', { offset: 0, limit: 3 })
    if (!page.ok) throw new Error(page.error.message)
    expect(page.value.items).toHaveLength(3)
    expect(page.value.hasMore).toBe(true)
    expect(page.value.items[0].fields[0].field).toBe('Email')
    expect(page.value.items[0].fields[0].source).not.toBe(page.value.items[0].fields[0].target)
    const rest = await readComparisonDifferences({ storage, dataDir }, c.id, 'Contact', { offset: 3, limit: 10 })
    expect(rest.ok && rest.value.items.length === 2 && !rest.value.hasMore).toBe(true)
  })

  it('refuses a comparison that has not finished', async () => {
    const c = await createComparison([objectSpec('Contact', { kind: 'external_id', field: 'Legacy_Id__c' }, CONTACT_FIELDS)])
    const result = await exportComparisonCsv({ storage, dataDir }, c.id)
    expect(result.ok).toBe(false)
  })
})

describe('offeredComparedFields', () => {
  it('drops Id and fields with a Masking_Rule', async () => {
    const selection = fieldSelection(await gateway.describe(PROD, 'Contact'), await gateway.describe(DEV, 'Contact'))
    const offered = offeredComparedFields(selection, { Email: { kind: 'masked_email' } })
    expect(offered).not.toContain('Id')
    expect(offered).not.toContain('Email')
    expect(offered).toContain('LastName')
    expect(offered).toContain('CreatedDate')
  })
})
