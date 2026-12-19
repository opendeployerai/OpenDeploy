import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { detailKeys } from '../org-details/kinds'
import { createOrgDetailService } from '../org-details/service'
import { UnknownOrgError } from '../salesforce/args'
import { MemoryOrgDetailStore } from '../storage/memory-org-details'
import { parseCsv, stringifyCsv } from './csv'
import type { IngestOp } from './gateway'
import { SAMPLE_INJECTED_ERROR, SampleDataError, SampleDataGateway, shuffleResults } from './sample-data-gateway'

const SOURCE = 'sample-prod'
const TARGET = 'sample-dev@opendeploy.sample'

let dir: string
let gw: SampleDataGateway

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'sample-data-gw-'))
  gw = new SampleDataGateway()
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

let fileCounter = 0
async function upload(rows: string[][]): Promise<string> {
  const file = path.join(dir, `upload-${++fileCounter}.csv`)
  await writeFile(file, stringifyCsv(rows), 'utf8')
  return file
}

async function readRows(file: string | null): Promise<Record<string, string>[]> {
  if (file === null) return []
  const [header, ...rows] = parseCsv(await readFile(file, 'utf8'))
  return rows.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i]])))
}

async function ingest(org: string, sobject: string, op: IngestOp, rows: string[][], externalId?: string) {
  const { jobId } = await gw.startIngest({ org, sobject, op, file: await upload(rows), externalId })
  expect(await gw.waitIngest({ org, jobId, op })).toEqual({ done: true })
  const files = await gw.ingestResults({ org, jobId, dir: path.join(dir, 'results') })
  return { ...files, successRows: await readRows(files.success), failedRows: await readRows(files.failed), unprocessedRows: await readRows(files.unprocessed) }
}

describe('SampleDataGateway describe and query', () => {
  it('reports mode sample and the sample objects', async () => {
    expect(gw.mode).toBe('sample')
    const names = (await gw.listObjects(SOURCE)).map((o) => o.name)
    expect(names).toEqual(expect.arrayContaining(['Account', 'Contact', 'Opportunity', 'Project__c']))
  })

  it('refuses an org that is not a sample org', async () => {
    await expect(gw.listObjects('someone@example.com')).rejects.toBeInstanceOf(UnknownOrgError)
  })

  it('describes lookups, master-detail fields, and a field only the production org has', async () => {
    const account = await gw.describe(SOURCE, 'account')
    expect(account.find((f) => f.name === 'ParentId')).toMatchObject({ type: 'reference', referenceTo: ['Account'], nillable: true, relationshipOrder: null })
    expect(account.some((f) => f.name === 'Tier__c')).toBe(true)
    expect((await gw.describe(TARGET, 'Account')).some((f) => f.name === 'Tier__c')).toBe(false)
    const project = await gw.describe(SOURCE, 'Project__c')
    expect(project.find((f) => f.name === 'Account__c')).toMatchObject({ nillable: false, relationshipOrder: 0 })
    expect(project.find((f) => f.name === 'Code__c')?.externalId).toBe(true)
    await expect(gw.describe(SOURCE, 'Nope__c')).rejects.toMatchObject({ code: 'unknown_object' })
  })

  it('counts with a WHERE condition and a LIMIT, and rejects bad queries', async () => {
    const all = await gw.count(SOURCE, 'SELECT COUNT() FROM Account')
    expect(all).toBe(12)
    expect(await gw.count(SOURCE, "SELECT COUNT() FROM Account WHERE (Industry = 'Technology')")).toBe(2)
    expect(await gw.count(SOURCE, 'SELECT Id FROM Account LIMIT 3')).toBe(3)
    await expect(gw.count(SOURCE, "SELECT COUNT() FROM Account WHERE (Missing__c = 'x')")).rejects.toMatchObject({
      code: 'invalid_query',
    })
  })

  it('returns the running user id', async () => {
    const id = await gw.userId(TARGET, TARGET)
    expect(id).toMatch(/^005[A-Za-z0-9]{15}$/)
    await expect(gw.userId(TARGET, 'nobody@example.com')).rejects.toBeInstanceOf(SampleDataError)
  })

  it('gives the target org missing, identical, and different records (R17.3)', async () => {
    const compared = ['Name', 'AccountNumber', 'Industry', 'Phone', 'AnnualRevenue']
    const src = new Map(gw.records(SOURCE, 'Account').map((r) => [r.Legacy_Id__c, r]))
    const tgt = new Map(gw.records(TARGET, 'Account').map((r) => [r.Legacy_Id__c, r]))
    let missing = 0
    let identical = 0
    let different = 0
    for (const [key, s] of src) {
      const t = tgt.get(key)
      if (!t) missing++
      else if (compared.every((f) => s[f] === t[f])) identical++
      else different++
    }
    expect(missing).toBeGreaterThan(0)
    expect(identical).toBeGreaterThan(0)
    expect(different).toBeGreaterThan(0)
    expect([...tgt.keys()].some((k) => !src.has(k))).toBe(true)
    // Ids differ per org.
    const shared = [...src.keys()].find((k) => tgt.has(k))!
    expect(src.get(shared)!.Id).not.toBe(tgt.get(shared)!.Id)
  })
})

describe('SampleDataGateway Org_Details (org-metadata-cache R1.8, R10.4)', () => {
  const USERNAME = 'sample-prod@opendeploy.sample'

  it('stores the Object_List and Object_Describe under mode sample and serves the Stored_Copy', async () => {
    let clock = Date.UTC(2026, 0, 1)
    const store = new MemoryOrgDetailStore().orgDetails
    const orgDetails = createOrgDetailService({ store, mode: () => 'sample', now: () => new Date(clock) })
    const gateway = new SampleDataGateway({ orgDetails })

    const objects = await gateway.listObjects(SOURCE)
    const fields = await gateway.describe(SOURCE, 'account')
    expect(objects.map((o) => o.name)).toContain('Account')
    expect(fields.map((f) => f.name)).toContain('Tier__c')

    const list = detailKeys.objectList(USERNAME)
    const account = detailKeys.objectDescribe(USERNAME, 'Account')
    const listRow = await store.get('sample', list.kind, list.scope, list.key)
    expect(listRow).not.toBeNull()
    expect(await store.get('sample', account.kind, account.scope, account.key)).not.toBeNull()
    expect(await store.get('cli', list.kind, list.scope, list.key)).toBeNull()

    // A fresh copy is served as stored; a Refresh reads again with a new Read_Time (R2.1, R3.6).
    clock += 1_000
    expect(await gateway.listObjects(SOURCE)).toEqual(objects)
    expect((await store.get('sample', list.kind, list.scope, list.key))?.readAt).toBe(listRow!.readAt)
    await gateway.listObjects(SOURCE, { refresh: true })
    expect((await store.get('sample', list.kind, list.scope, list.key))?.readAt).toBe(new Date(clock).toISOString())
  })

  it('checks the org and object before reading, so nothing is stored for them', async () => {
    const store = new MemoryOrgDetailStore().orgDetails
    const gateway = new SampleDataGateway({ orgDetails: createOrgDetailService({ store, mode: () => 'sample' }) })
    await expect(gateway.describe(SOURCE, 'Nope__c')).rejects.toBeInstanceOf(SampleDataError)
    await expect(gateway.listObjects('nobody@example.com')).rejects.toBeInstanceOf(UnknownOrgError)
    const missing = detailKeys.objectDescribe(USERNAME, 'Nope__c')
    expect(await store.get('sample', missing.kind, missing.scope, missing.key)).toBeNull()
  })
})

describe('SampleDataGateway exports', () => {
  it('writes the query result after the wait, and can report an expired wait first', async () => {
    gw.setWaitsBeforeDone(1)
    const outputFile = path.join(dir, 'export', 'Account.csv')
    const { jobId } = await gw.startExport({ org: SOURCE, query: "SELECT Id, name FROM Account WHERE (ParentId != null)", outputFile })
    expect(await gw.waitExport({ org: SOURCE, jobId })).toEqual({ done: false })
    expect(await gw.waitExport({ org: SOURCE, jobId })).toEqual({ done: true })
    const rows = parseCsv(await readFile(outputFile, 'utf8'))
    expect(rows[0]).toEqual(['Id', 'Name'])
    expect(rows).toHaveLength(1 + 4)
  })

  it('refuses a job id from another org or of another kind', async () => {
    const { jobId } = await gw.startExport({ org: SOURCE, query: 'SELECT Id FROM Account', outputFile: path.join(dir, 'a.csv') })
    await expect(gw.waitExport({ org: TARGET, jobId })).rejects.toMatchObject({ code: 'unknown_job' })
    await expect(gw.waitIngest({ org: SOURCE, jobId, op: 'insert' })).rejects.toMatchObject({ code: 'invalid_job' })
  })
})

describe('SampleDataGateway ingest', () => {
  it('inserts rows and returns echoed results in a different order (R17.2)', async () => {
    const parent = gw.records(TARGET, 'Account')[0].Id
    const sent = Array.from({ length: 6 }, (_, i) => [`New ${i}`, parent, `NEW-${i}`])
    const result = await ingest(TARGET, 'Account', 'insert', [['Name', 'ParentId', 'Legacy_Id__c'], ...sent])
    expect(result).toMatchObject({ processed: 6, failedCount: 0, failed: null, unprocessed: null })
    const echoed = result.successRows.map((r) => [r.Name, r.ParentId, r.Legacy_Id__c])
    expect(echoed).not.toEqual(sent)
    expect([...echoed].sort()).toEqual([...sent].sort())
    expect(result.successRows.every((r) => r.sf__Created === 'true' && /^001/.test(r.sf__Id))).toBe(true)
    const created = gw.records(TARGET, 'Account').find((r) => r.Legacy_Id__c === 'NEW-0')!
    expect(created).toMatchObject({ Name: 'New 0', ParentId: parent, OwnerId: await gw.userId(TARGET, TARGET) })
  })

  it('fails rows with missing required fields or bad references', async () => {
    const result = await ingest(TARGET, 'Contact', 'insert', [
      ['LastName', 'AccountId'],
      ['', ''],
      ['Doe', '001000000000000AAA'],
      ['Roe', ''],
    ])
    expect(result.processed).toBe(3)
    expect(result.failedCount).toBe(2)
    const errors = result.failedRows.map((r) => r.sf__Error.split(':')[0]).sort()
    expect(errors).toEqual(['INVALID_CROSS_REFERENCE_KEY', 'REQUIRED_FIELD_MISSING'])
    expect(result.successRows.map((r) => r.LastName)).toEqual(['Roe'])
  })

  it('refuses an upload with a column that is not a field', async () => {
    await expect(
      gw.startIngest({ org: TARGET, sobject: 'Account', op: 'insert', file: await upload([['Name', 'Bogus__c'], ['x', 'y']]) }),
    ).rejects.toMatchObject({ code: 'invalid_job' })
  })

  it('applies injected failures, honoring times, and unprocessed rows', async () => {
    gw.injectRowFailures(
      { sobject: 'Account', match: (row) => row.Name === 'Fail once', times: 1 },
      { sobject: 'account', op: 'insert', org: 'sample-dev', match: (row) => row.Name === 'Skip me', outcome: 'unprocessed' },
    )
    const first = await ingest(TARGET, 'Account', 'insert', [['Name'], ['Fail once'], ['Skip me'], ['Fine']])
    expect(first).toMatchObject({ processed: 2, failedCount: 1 })
    expect(first.failedRows).toEqual([{ sf__Id: '', sf__Error: SAMPLE_INJECTED_ERROR, Name: 'Fail once' }])
    expect(first.unprocessedRows).toEqual([{ Name: 'Skip me' }])

    const retry = await ingest(TARGET, 'Account', 'insert', [['Name'], ['Fail once']])
    expect(retry).toMatchObject({ processed: 1, failedCount: 0 })

    gw.clearInjectedFailures()
    expect((await ingest(TARGET, 'Account', 'insert', [['Name'], ['Skip me']])).failedCount).toBe(0)
  })

  it('upserts by an External ID field', async () => {
    const existing = gw.records(TARGET, 'Account')[0]
    const result = await ingest(
      TARGET,
      'Account',
      'upsert',
      [['Name', 'Legacy_Id__c'], ['Renamed', existing.Legacy_Id__c], ['Brand new', 'UPS-1'], ['No key', '']],
      'Legacy_Id__c',
    )
    expect(result.failedRows.map((r) => r.sf__Error.split(':')[0])).toEqual(['MISSING_ARGUMENT'])
    const byName = new Map(result.successRows.map((r) => [r.Name, r]))
    expect(byName.get('Renamed')).toMatchObject({ sf__Id: existing.Id, sf__Created: 'false' })
    expect(byName.get('Brand new')?.sf__Created).toBe('true')
    await expect(
      gw.startIngest({ org: TARGET, sobject: 'Account', op: 'upsert', file: await upload([['Name'], ['x']]), externalId: 'Name' }),
    ).rejects.toMatchObject({ code: 'invalid_job' })
  })

  it('updates only the non-blank cells', async () => {
    const [a, b] = gw.records(TARGET, 'Account')
    const result = await ingest(TARGET, 'Account', 'update', [['Id', 'ParentId', 'Phone'], [b.Id, a.Id, '']])
    expect(result.successRows).toEqual([{ sf__Id: b.Id, sf__Created: 'false', Id: b.Id, ParentId: a.Id, Phone: '' }])
    const updated = gw.records(TARGET, 'Account').find((r) => r.Id === b.Id)!
    expect(updated.ParentId).toBe(a.Id)
    expect(updated.Phone).toBe(b.Phone)
  })

  it('deletes records, cascades master-detail children, and reports already deleted ids', async () => {
    const project = gw.records(TARGET, 'Project__c')[0]
    const account = project.Account__c
    const first = await ingest(TARGET, 'Account', 'delete', [['Id'], [account]])
    expect(first.successRows).toEqual([{ sf__Id: account, sf__Created: 'false', Id: account }])
    expect(gw.records(TARGET, 'Project__c').some((r) => r.Id === project.Id)).toBe(false)
    const again = await ingest(TARGET, 'Account', 'delete', [['Id'], [account]])
    expect(again.failedRows[0].sf__Error).toMatch(/^ENTITY_IS_DELETED/)
  })

  it('does not change the source org when loading the target', async () => {
    const before = gw.records(SOURCE, 'Account').length
    await ingest(TARGET, 'Account', 'insert', [['Name'], ['Only target']])
    expect(gw.records(SOURCE, 'Account')).toHaveLength(before)
  })
})

describe('shuffleResults', () => {
  it('never keeps the input order for two or more rows', () => {
    const identity = () => 0.999999
    expect(shuffleResults([1, 2], identity)).toEqual([2, 1])
    expect(shuffleResults([1], identity)).toEqual([1])
    expect(shuffleResults([], identity)).toEqual([])
  })
})
