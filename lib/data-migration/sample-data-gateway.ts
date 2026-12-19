/**
 * SampleDataGateway: the DataGateway used when the Org_Data_Source is
 * `sample` (R17).
 *
 * Every sample org (the five built-in ones in `lib/salesforce/sample-orgs.ts`
 * and the ones sample mode simulates at runtime) gets built-in objects,
 * Field_Describes, and records: Account (with a self-referencing ParentId),
 * Contact, Opportunity, the custom object Project__c (master-detail to
 * Account), and User. Exports, Load_Jobs, results, and deletions are
 * simulated in memory and through files in the paths the caller passes. No
 * Salesforce_CLI process is started, and this module graph never loads
 * `child_process` or the CLI_Runner (R17.1): it imports only `node:fs`,
 * `node:path`, the pure CSV and SOQL modules, the sample org list, and the
 * OrgDetailService with its in-memory store (whose gateway imports are
 * type-only).
 *
 * Org_Details (org-metadata-cache R10.4). `listObjects` and `describe` are
 * loaders read through the OrgDetailService, like the CLI gateway's, so
 * sample screens get Read_Times and Refresh too. Their rows use
 * `mode: 'sample'` (R1.8).
 *
 * Sample data (R17.3). `sample-prod` holds the full base data set. Every other
 * org holds a variant of it: for each base record, by its index and a
 * per-org offset, the record is missing, different in one field, or identical.
 * Each variant org also has one Account and one Contact the base set does
 * not have. Records of the same base record share `Legacy_Id__c` (and
 * `Code__c` on Project__c) in every org, so comparisons can match them. Ids
 * differ per org.
 *
 * Results out of order (R17.2). Each result file of an ingest job lists its
 * rows in a seeded shuffle, and a file with two or more rows never keeps
 * the upload order. Result rows echo the uploaded cells exactly.
 *
 * Test hooks: `injectRowFailures` makes matching rows fail (or come back
 * unprocessed), `setWaitsBeforeDone` makes waits return `{ done: false }`
 * first, as an expired CLI wait does, and `records` reads an org's data.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { detailKeys, type DetailKind, type DetailValue, type ObjectDescribe } from '../org-details/kinds'
import { createOrgDetailService, type GetOptions, type Loader, type OrgDetailService } from '../org-details/service'
import { readDetail, type DetailCollector } from '../org-details/detail-meta'
import { assertKnownOrg } from '../salesforce/args'
import type { AuthorizedOrg } from '../salesforce/gateway'
import { findSimulatedOrg, listAllSampleOrgs, SAMPLE_ORGS } from '../salesforce/sample-orgs'
import type { SampleOrgKey } from '../source-org'
import { MemoryOrgDetailStore } from '../storage/memory-org-details'
import { parseCsv, stringifyCsv } from './csv'
import type {
  DataGateway,
  DetailReadOptions,
  FieldInfo,
  IngestOp,
  IngestResultFiles,
  IngestStart,
  JobOutcome,
  SObjectSummary,
} from './gateway'
import { bindQuery, matchesWhere, parseSoql, SoqlError, type ParsedQuery } from './sample-soql'

/* ------------------------------------------------------------ errors */

export type SampleDataErrorCode = 'unknown_object' | 'invalid_query' | 'invalid_job' | 'unknown_job' | 'job_not_done' | 'not_found'

/** What the sample gateway throws where the CLI would report an error. */
export class SampleDataError extends Error {
  readonly code: SampleDataErrorCode
  constructor(code: SampleDataErrorCode, message: string) {
    super(message)
    this.name = 'SampleDataError'
    this.code = code
  }
}

/* --------------------------------------------------------- describes */

type SampleField = FieldInfo & {
  /** Salesforce fills the field on create when it is blank (OwnerId, checkboxes, CreatedDate). */
  defaulted?: boolean
}

type SampleObject = {
  summary: SObjectSummary
  /** The 3-character key prefix of record ids. */
  prefix: string
  fields: SampleField[]
}

type FieldOptions = Partial<Omit<SampleField, 'name' | 'type'>>

function field(name: string, type: string, options: FieldOptions = {}): SampleField {
  const fixedLength = ['string', 'textarea', 'email', 'phone', 'url', 'picklist', 'id', 'reference']
  return {
    name,
    type,
    length: options.length ?? (fixedLength.includes(type) ? (type === 'id' || type === 'reference' ? 18 : 255) : null),
    createable: options.createable ?? true,
    updateable: options.updateable ?? options.createable ?? true,
    nillable: options.nillable ?? true,
    externalId: options.externalId ?? false,
    referenceTo: options.referenceTo ?? [],
    relationshipOrder: options.relationshipOrder ?? null,
    ...(options.defaulted ? { defaulted: true } : {}),
  }
}

const ID = field('Id', 'id', { createable: false, updateable: false, nillable: false })
const CREATED_DATE = field('CreatedDate', 'datetime', { createable: false, updateable: false, nillable: false, defaulted: true })
const OWNER = field('OwnerId', 'reference', { referenceTo: ['User'], nillable: false, defaulted: true })
const LEGACY_ID = field('Legacy_Id__c', 'string', { length: 40, externalId: true })

/** Fields only `sample-prod` has, so field selection shows a source-only or target-only field. */
const PROD_ONLY_FIELDS: Readonly<Record<string, readonly SampleField[]>> = {
  Account: [field('Tier__c', 'picklist')],
}

const OBJECTS: readonly SampleObject[] = [
  {
    summary: { name: 'Account', label: 'Account', custom: false, createable: true, queryable: true },
    prefix: '001',
    fields: [
      ID,
      field('Name', 'string', { nillable: false }),
      field('AccountNumber', 'string', { length: 40 }),
      field('Industry', 'picklist'),
      field('Phone', 'phone', { length: 40 }),
      field('AnnualRevenue', 'currency'),
      field('ParentId', 'reference', { referenceTo: ['Account'] }),
      OWNER,
      LEGACY_ID,
      CREATED_DATE,
    ],
  },
  {
    summary: { name: 'Contact', label: 'Contact', custom: false, createable: true, queryable: true },
    prefix: '003',
    fields: [
      ID,
      field('FirstName', 'string', { length: 40 }),
      field('LastName', 'string', { length: 80, nillable: false }),
      field('Email', 'email', { length: 80 }),
      field('Phone', 'phone', { length: 40 }),
      field('AccountId', 'reference', { referenceTo: ['Account'] }),
      OWNER,
      LEGACY_ID,
      CREATED_DATE,
    ],
  },
  {
    summary: { name: 'Opportunity', label: 'Opportunity', custom: false, createable: true, queryable: true },
    prefix: '006',
    fields: [
      ID,
      field('Name', 'string', { length: 120, nillable: false }),
      field('StageName', 'picklist', { nillable: false }),
      field('CloseDate', 'date', { nillable: false }),
      field('Amount', 'currency'),
      field('IsPrivate', 'boolean', { nillable: false, defaulted: true }),
      field('AccountId', 'reference', { referenceTo: ['Account'] }),
      OWNER,
      LEGACY_ID,
      CREATED_DATE,
    ],
  },
  {
    summary: { name: 'Project__c', label: 'Project', custom: true, createable: true, queryable: true },
    prefix: 'a01',
    fields: [
      ID,
      field('Name', 'string', { length: 80, nillable: false }),
      field('Account__c', 'reference', { referenceTo: ['Account'], nillable: false, relationshipOrder: 0 }),
      field('Budget__c', 'currency'),
      field('Start_Date__c', 'date'),
      field('Active__c', 'boolean', { nillable: false, defaulted: true }),
      field('Code__c', 'string', { length: 20, externalId: true }),
      CREATED_DATE,
    ],
  },
  {
    summary: { name: 'User', label: 'User', custom: false, createable: true, queryable: true },
    prefix: '005',
    fields: [
      ID,
      field('Username', 'string', { length: 80, nillable: false }),
      field('Name', 'string', { length: 121, createable: false, updateable: false }),
      field('Email', 'email', { length: 128, nillable: false }),
      field('IsActive', 'boolean', { nillable: false, defaulted: true }),
      CREATED_DATE,
    ],
  },
]

/* ------------------------------------------------------- base records */

type Row = Record<string, string>

/** A base record: its fields without `Id`, `OwnerId`, and `CreatedDate`; references are base indexes. */
type BaseRecord = { values: Row; refs: Record<string, number | null> }

const COMPANIES = [
  'Acme Corporation', 'Globex', 'Initech', 'Umbrella Group', 'Stark Industries', 'Wayne Enterprises',
  'Wonka Foods', 'Tyrell Systems', 'Cyberdyne', 'Soylent Partners', 'Hooli', 'Vandelay Imports',
]
const INDUSTRIES = ['Technology', 'Manufacturing', 'Finance', 'Healthcare', 'Retail', 'Energy']
const FIRST_NAMES = ['Ada', 'Grace', 'Alan', 'Linus', 'Margaret', 'Dennis', 'Barbara', 'Ken', 'Radia', 'Tim', 'Frances', 'Edsger']
const LAST_NAMES = ['Lovelace', 'Hopper', 'Turing', 'Torvalds', 'Hamilton', 'Ritchie', 'Liskov', 'Thompson', 'Perlman', 'Berners-Lee', 'Allen', 'Dijkstra']
const STAGES = ['Prospecting', 'Qualification', 'Proposal/Price Quote', 'Closed Won', 'Closed Lost']

const pad = (n: number, width: number) => String(n).padStart(width, '0')

function baseAccounts(): BaseRecord[] {
  return COMPANIES.map((name, i) => ({
    values: {
      Name: name,
      AccountNumber: `AC-${pad(1000 + i, 5)}`,
      Industry: INDUSTRIES[i % INDUSTRIES.length],
      Phone: `(555) 010-${pad(i, 4)}`,
      AnnualRevenue: String((i + 1) * 250000),
      Legacy_Id__c: `ACC-${pad(i + 1, 4)}`,
      Tier__c: ['Gold', 'Silver', 'Bronze'][i % 3],
    },
    // Accounts 8 to 11 belong to accounts 0 to 3: a self-referencing hierarchy.
    refs: { ParentId: i >= 8 ? i - 8 : null },
  }))
}

function baseContacts(): BaseRecord[] {
  return Array.from({ length: 24 }, (_, i) => {
    const first = FIRST_NAMES[i % FIRST_NAMES.length]
    const last = LAST_NAMES[(i * 5) % LAST_NAMES.length]
    return {
      values: {
        FirstName: first,
        LastName: last,
        Email: `${first}.${last}${i}@example.com`.toLowerCase(),
        Phone: `(555) 020-${pad(i, 4)}`,
        Legacy_Id__c: `CON-${pad(i + 1, 4)}`,
      },
      // The last two contacts have no account.
      refs: { AccountId: i < 22 ? Math.floor(i / 2) : null },
    }
  })
}

function baseOpportunities(): BaseRecord[] {
  return Array.from({ length: 18 }, (_, i) => ({
    values: {
      Name: `${COMPANIES[i % COMPANIES.length]} deal ${Math.floor(i / COMPANIES.length) + 1}`,
      StageName: STAGES[i % STAGES.length],
      CloseDate: `2026-${pad((i % 12) + 1, 2)}-${pad((i % 27) + 1, 2)}`,
      Amount: String((i + 1) * 2500),
      IsPrivate: i % 5 === 0 ? 'true' : 'false',
      Legacy_Id__c: `OPP-${pad(i + 1, 4)}`,
    },
    refs: { AccountId: i % COMPANIES.length },
  }))
}

function baseProjects(): BaseRecord[] {
  return Array.from({ length: 8 }, (_, i) => ({
    values: {
      Name: `Project ${String.fromCharCode(65 + i)}`,
      Budget__c: String((i + 1) * 10000),
      Start_Date__c: `2026-${pad(i + 1, 2)}-01`,
      Active__c: i % 3 === 0 ? 'false' : 'true',
      Code__c: `PRJ-${pad(i + 1, 3)}`,
    },
    refs: { Account__c: i },
  }))
}

/** The field each object changes in a "different" record. */
const DIFFERENT: Readonly<Record<string, (values: Row) => Row>> = {
  Account: (v) => ({ ...v, Phone: v.Phone.replace('010', '099') }),
  Contact: (v) => ({ ...v, Email: `changed.${v.Email}` }),
  Opportunity: (v) => ({ ...v, Amount: String(Number(v.Amount) + 1000) }),
  Project__c: (v) => ({ ...v, Budget__c: String(Number(v.Budget__c) + 500) }),
}

/** The extra record each variant org has. */
const EXTRA: Readonly<Record<string, (env: string) => BaseRecord>> = {
  Account: (env) => ({
    values: { Name: `${env.toUpperCase()} Only Account`, Industry: 'Technology', Legacy_Id__c: `ACC-${env.toUpperCase()}-1` },
    refs: { ParentId: null },
  }),
  Contact: (env) => ({
    values: { FirstName: 'Sample', LastName: `${env.toUpperCase()} Only`, Legacy_Id__c: `CON-${env.toUpperCase()}-1` },
    refs: { AccountId: null },
  }),
}

/** Per-org offsets of the variant; `null` is the full base set. */
const VARIANT_OFFSET: Readonly<Record<SampleOrgKey, number | null>> = { prod: null, dev: 0, qa: 1, uat: 2, hotfix: 3 }

type Variant = 'same' | 'different' | 'missing'

function variantOf(offset: number | null, index: number): Variant {
  if (offset === null) return 'same'
  const r = (index + offset) % 5
  return r === 0 ? 'missing' : r === 1 ? 'different' : 'same'
}

const BASE_CREATED = Date.UTC(2025, 0, 6, 9, 0, 0)

/* ------------------------------------------------------------ org data */

type OrgData = {
  username: string
  env: SampleOrgKey
  seq: number
  counter: number
  runningUserId: string
  /** Object name to records keyed by the 15-character id. */
  records: Map<string, Map<string, Row>>
  /** 15-character ids of deleted records. */
  deleted: Set<string>
}

const toId15 = (id: string) => id.slice(0, 15)

function environmentOf(org: AuthorizedOrg): SampleOrgKey {
  const builtIn = SAMPLE_ORGS.find((o) => o.username === org.username)
  if (builtIn) return builtIn.environment
  if (org.isScratch) return 'dev'
  if (org.isSandbox) return 'qa'
  return 'prod'
}

/* ---------------------------------------------------------------- jobs */

type ExportJob = {
  kind: 'export'
  org: string
  outputFile: string
  header: string[]
  rows: string[][]
  waitsLeft: number
}

type IngestJob = {
  kind: 'ingest'
  org: string
  op: IngestOp
  sobject: string
  header: string[]
  success: string[][]
  failed: string[][]
  unprocessed: string[][]
  waitsLeft: number
}

type Job = ExportJob | IngestJob

/** A rule that makes matching uploaded rows fail, for tests and demos. */
export type SampleRowFailure = {
  /** Object API name, case-insensitive. */
  sobject: string
  /** Only jobs of this operation. Default: every operation. */
  op?: IngestOp
  /** Only jobs against this org (username or alias). Default: every org. */
  org?: string
  /** Gets the uploaded row keyed by the uploaded header. */
  match: (row: Readonly<Record<string, string>>) => boolean
  /** The `sf__Error` text. Default: a FIELD_CUSTOM_VALIDATION_EXCEPTION. */
  error?: string
  /** `unprocessed` puts the row in the unprocessed file instead. Default: `failed`. */
  outcome?: 'failed' | 'unprocessed'
  /** How many rows this rule fails before it stops. Default: no limit. */
  times?: number
}

export const SAMPLE_INJECTED_ERROR = 'FIELD_CUSTOM_VALIDATION_EXCEPTION:Sample mode rejected this row:--'

/** Deterministic PRNG (mulberry32) for result shuffles. */
function prng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * The rows in a shuffled order. With two or more rows the result is never
 * the input order: an identity shuffle is rotated by one.
 */
export function shuffleResults<T>(rows: readonly T[], random: () => number): T[] {
  const order = rows.map((_, i) => i)
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1))
    ;[order[i], order[j]] = [order[j], order[i]]
  }
  if (order.length >= 2 && order.every((v, i) => v === i)) order.push(order.shift()!)
  return order.map((i) => rows[i])
}

/* ------------------------------------------------------------- values */

type RowOutcome = { kind: 'success'; id: string; created: boolean } | { kind: 'failed'; id: string; error: string }

const SALESFORCE_ID = /^[A-Za-z0-9]{15}(?:[A-Za-z0-9]{3})?$/
const NUMERIC = new Set(['int', 'double', 'currency', 'percent'])
/** A cell value that sets the field to null in Bulk API 2.0. Blank cells leave a field unchanged on update. */
const NULL_CELL = '#N/A'

function fieldError(code: string, message: string, fieldName: string): string {
  return `${code}:${message}:${fieldName} --`
}

/* ------------------------------------------------------------ gateway */

export type SampleDataGatewayOptions = {
  /**
   * Where Object_Lists and Object_Describes are stored (org-metadata-cache
   * R10.4). `getDataGateway()` passes the process-wide service, whose rows
   * use `mode: 'sample'` in sample mode (R1.8). Default: a service over its
   * own in-memory store, so gateways built directly share no copies.
   */
  orgDetails?: OrgDetailService
}

export class SampleDataGateway implements DataGateway {
  readonly mode = 'sample' as const

  private readonly orgDetails: OrgDetailService

  constructor(options: SampleDataGatewayOptions = {}) {
    this.orgDetails =
      options.orgDetails ?? createOrgDetailService({ store: new MemoryOrgDetailStore().orgDetails, mode: () => 'sample' })
  }

  private readonly orgs = new Map<string, OrgData>()
  private readonly jobs = new Map<string, Job>()
  private jobCounter = 0
  private simulatedSeq = 10
  private failures: Array<SampleRowFailure & { used: number }> = []
  private waitsBeforeDone = 0

  /* ---------------------------------------------------------- hooks */

  /** Test hook: rows matching any rule fail (or come back unprocessed) in later ingest jobs. */
  injectRowFailures(...failures: SampleRowFailure[]): void {
    for (const failure of failures) this.failures.push({ ...failure, used: 0 })
  }

  /** Test hook: forget every injected failure rule. */
  clearInjectedFailures(): void {
    this.failures = []
  }

  /** Test hook: each later job returns `{ done: false }` this many times before it finishes. */
  setWaitsBeforeDone(count: number): void {
    if (!Number.isInteger(count) || count < 0) throw new RangeError('The wait count must be a whole number of 0 or more.')
    this.waitsBeforeDone = count
  }

  /** Test hook: copies of the records of `sobject` in `org`, in creation order. */
  records(org: string, sobject: string): Row[] {
    const data = this.org(org)
    const object = this.object(sobject)
    return [...this.table(data, object.summary.name).values()].map((row) => ({ ...row }))
  }

  /* ------------------------------------------------------- describe */

  /** The org's Object_List, through the `object_list` Org_Detail (R10.4). */
  async listObjects(org: string, options: DetailReadOptions = {}): Promise<SObjectSummary[]> {
    const data = this.org(org)
    const { kind, scope, key } = detailKeys.objectList(data.username)
    const list = await this.detail(kind, scope, key, async () => OBJECTS.map((o) => ({ ...o.summary })), options)
    return list.map((s) => ({ ...s }))
  }

  /** The object's Field_Describe, through the `object_describe` Org_Detail (R10.4). */
  async describe(org: string, sobject: string, options: DetailReadOptions = {}): Promise<FieldInfo[]> {
    const data = this.org(org)
    const object = this.object(sobject)
    const { kind, scope, key } = detailKeys.objectDescribe(data.username, object.summary.name)
    const load = async (): Promise<ObjectDescribe> => {
      const value = { summary: { ...object.summary }, fields: this.fieldInfos(data, object) }
      // As in cli mode, a describe read updates the object's flags in the stored Object_List (R4.5).
      await this.orgDetails.mergeObjectFlags(data.username, value.summary).catch(() => undefined)
      return value
    }
    const { fields } = await this.detail(kind, scope, key, load, options)
    return fields.map((f) => ({ ...f, referenceTo: [...f.referenceTo] }))
  }

  /**
   * One stored Org_Detail. As in the CLI gateway, a failed read with a copy
   * returns the copy when `options.detail` is given and otherwise rethrows
   * the loader's own error.
   */
  private async detail<K extends DetailKind>(
    kind: K,
    scope: string,
    key: string,
    load: Loader<K>,
    options: GetOptions & { detail?: DetailCollector },
  ): Promise<DetailValue[K]> {
    const { detail: collector, ...get } = options
    return (await readDetail(kind, () => this.orgDetails.get(kind, scope, key, load, get), collector)).value
  }

  private fieldInfos(data: OrgData, object: SampleObject): FieldInfo[] {
    return this.fieldsOf(data, object).map((f) => ({
      name: f.name,
      type: f.type,
      length: f.length,
      createable: f.createable,
      updateable: f.updateable,
      nillable: f.nillable,
      externalId: f.externalId,
      referenceTo: [...f.referenceTo],
      relationshipOrder: f.relationshipOrder,
    }))
  }

  /* ---------------------------------------------------------- query */

  async count(org: string, query: string): Promise<number> {
    const data = this.org(org)
    return this.runQuery(data, query).rows.length
  }

  async userId(org: string, username: string): Promise<string> {
    const data = this.org(org)
    const wanted = String(username).toLowerCase()
    for (const row of this.table(data, 'User').values()) {
      if (row.Username.toLowerCase() === wanted) return row.Id
    }
    throw new SampleDataError('not_found', 'No User record has that username in the sample org.')
  }

  async startExport(input: { org: string; query: string; outputFile: string }): Promise<{ jobId: string }> {
    const data = this.org(input.org)
    const { query, rows } = this.runQuery(data, input.query)
    if (query.select === 'count') throw new SampleDataError('invalid_query', 'A bulk export cannot use SELECT COUNT().')
    const header = query.select
    const jobId = this.newJobId()
    this.jobs.set(jobId, {
      kind: 'export',
      org: data.username,
      outputFile: input.outputFile,
      header,
      rows: rows.map((row) => header.map((name) => row[name] ?? '')),
      waitsLeft: this.waitsBeforeDone,
    })
    return { jobId }
  }

  async waitExport(input: { org: string; jobId: string }): Promise<JobOutcome> {
    const job = this.job(input.org, input.jobId)
    if (job.kind !== 'export') throw new SampleDataError('invalid_job', 'The job is not an export job.')
    if (job.waitsLeft > 0) {
      job.waitsLeft--
      return { done: false }
    }
    await mkdir(path.dirname(job.outputFile), { recursive: true })
    await writeFile(job.outputFile, stringifyCsv([job.header, ...job.rows]), 'utf8')
    return { done: true }
  }

  /* --------------------------------------------------------- ingest */

  async startIngest(input: IngestStart): Promise<{ jobId: string }> {
    const data = this.org(input.org)
    const object = this.object(input.sobject)
    const fields = this.fieldsOf(data, object)
    const byName = new Map(fields.map((f) => [f.name.toLowerCase(), f] as const))

    if (!['insert', 'upsert', 'update', 'delete'].includes(input.op)) {
      throw new SampleDataError('invalid_job', 'The ingest operation is not supported.')
    }
    const parsed = parseCsv(await readFile(input.file, 'utf8'))
    if (parsed.length === 0) throw new SampleDataError('invalid_job', 'The upload file has no header row.')
    const header = parsed[0]
    const lines = parsed.slice(1)

    // Column checks fail the whole job, as Salesforce does for an unknown column.
    const columns = header.map((name) => {
      const f = byName.get(name.toLowerCase())
      if (!f && input.op !== 'delete') {
        throw new SampleDataError('invalid_job', `The column ${name} is not a field of ${object.summary.name}.`)
      }
      return f ?? null
    })
    const idColumn = columns.findIndex((f) => f?.name === 'Id')
    if ((input.op === 'update' || input.op === 'delete') && idColumn === -1) {
      throw new SampleDataError('invalid_job', 'The upload file needs an Id column.')
    }
    let externalColumn = -1
    if (input.op === 'upsert') {
      const ext = input.externalId ? byName.get(input.externalId.toLowerCase()) : undefined
      if (!ext || !ext.externalId) {
        throw new SampleDataError('invalid_job', 'The upsert needs an External ID field of the object.')
      }
      externalColumn = columns.findIndex((f) => f?.name === ext.name)
      if (externalColumn === -1) throw new SampleDataError('invalid_job', `The upload file needs a ${ext.name} column.`)
    }

    const jobId = this.newJobId()
    const job: IngestJob = {
      kind: 'ingest',
      org: data.username,
      op: input.op,
      sobject: object.summary.name,
      header,
      success: [],
      failed: [],
      unprocessed: [],
      waitsLeft: this.waitsBeforeDone,
    }

    for (const line of lines) {
      const cells = header.map((_, i) => line[i] ?? '')
      const keyed: Row = {}
      header.forEach((name, i) => (keyed[name] = cells[i]))
      const injected = this.injectedFailure(data.username, input.op, object.summary.name, keyed)
      if (injected?.outcome === 'unprocessed') {
        job.unprocessed.push(cells)
        continue
      }
      const outcome: RowOutcome = injected
        ? { kind: 'failed', id: idColumn >= 0 ? cells[idColumn] : '', error: injected.error ?? SAMPLE_INJECTED_ERROR }
        : this.applyRow(data, object, fields, input.op, columns, cells, idColumn, externalColumn)
      if (outcome.kind === 'success') job.success.push([outcome.id, outcome.created ? 'true' : 'false', ...cells])
      else job.failed.push([outcome.id, outcome.error, ...cells])
    }

    const random = prng(hashString(jobId))
    job.success = shuffleResults(job.success, random)
    job.failed = shuffleResults(job.failed, random)
    job.unprocessed = shuffleResults(job.unprocessed, random)
    this.jobs.set(jobId, job)
    return { jobId }
  }

  async waitIngest(input: { org: string; jobId: string; op: IngestOp }): Promise<JobOutcome> {
    const job = this.job(input.org, input.jobId)
    if (job.kind !== 'ingest' || job.op !== input.op) {
      throw new SampleDataError('invalid_job', `The job is not a ${input.op} job.`)
    }
    if (job.waitsLeft > 0) {
      job.waitsLeft--
      return { done: false }
    }
    return { done: true }
  }

  async ingestResults(input: { org: string; jobId: string; dir: string }): Promise<IngestResultFiles> {
    const job = this.job(input.org, input.jobId)
    if (job.kind !== 'ingest') throw new SampleDataError('invalid_job', 'The job is not an ingest job.')
    if (job.waitsLeft > 0) throw new SampleDataError('job_not_done', 'The job has not finished yet.')
    await mkdir(input.dir, { recursive: true })
    const write = async (suffix: string, header: string[], rows: string[][]): Promise<string | null> => {
      if (rows.length === 0) return null
      const file = path.join(input.dir, `${input.jobId}-${suffix}-records.csv`)
      await writeFile(file, stringifyCsv([header, ...rows]), 'utf8')
      return file
    }
    return {
      success: await write('success', ['sf__Id', 'sf__Created', ...job.header], job.success),
      failed: await write('failed', ['sf__Id', 'sf__Error', ...job.header], job.failed),
      unprocessed: await write('unprocessed', job.header, job.unprocessed),
      processed: job.success.length + job.failed.length,
      failedCount: job.failed.length,
    }
  }

  /* ------------------------------------------------------- internals */

  private org(value: string): OrgData {
    const all = listAllSampleOrgs()
    assertKnownOrg(value, all)
    const org = SAMPLE_ORGS.find((o) => o.username === value || o.alias === value) ?? findSimulatedOrg(value)
    if (!org) throw new SampleDataError('not_found', 'The sample org is not available.')
    let data = this.orgs.get(org.username)
    if (!data) {
      const builtIn = SAMPLE_ORGS.findIndex((o) => o.username === org.username)
      data = this.seed(org.username, environmentOf(org), builtIn >= 0 ? builtIn : this.simulatedSeq++)
      this.orgs.set(org.username, data)
    }
    return data
  }

  private object(sobject: string): SampleObject {
    const wanted = String(sobject).toLowerCase()
    const object = OBJECTS.find((o) => o.summary.name.toLowerCase() === wanted)
    if (!object) throw new SampleDataError('unknown_object', `The object ${sobject} does not exist in the sample org.`)
    return object
  }

  private fieldsOf(data: OrgData, object: SampleObject): SampleField[] {
    const extra = data.env === 'prod' ? (PROD_ONLY_FIELDS[object.summary.name] ?? []) : []
    if (extra.length === 0) return object.fields
    // Insert before CreatedDate so system fields stay last.
    return [...object.fields.slice(0, -1), ...extra, object.fields[object.fields.length - 1]]
  }

  private table(data: OrgData, sobject: string): Map<string, Row> {
    let table = data.records.get(sobject)
    if (!table) {
      table = new Map()
      data.records.set(sobject, table)
    }
    return table
  }

  private job(org: string, jobId: string): Job {
    const data = this.org(org)
    const job = this.jobs.get(jobId)
    if (!job || job.org !== data.username) throw new SampleDataError('unknown_job', 'No job with that id exists in the sample org.')
    return job
  }

  private newJobId(): string {
    this.jobCounter++
    return `750SJ${this.jobCounter.toString(36).toUpperCase().padStart(13, '0')}`
  }

  /** A new 18-character id: key prefix, `S`, the org's sequence, a counter, and the case checksum. */
  private newId(data: OrgData, object: SampleObject): string {
    data.counter++
    const id15 = `${object.prefix}S${data.seq.toString(36).toUpperCase().padStart(2, '0')}${data.counter.toString(36).padStart(9, '0')}`
    return id15 + idChecksum(id15)
  }

  private injectedFailure(org: string, op: IngestOp, sobject: string, row: Row): (SampleRowFailure & { used: number }) | null {
    for (const failure of this.failures) {
      if (failure.sobject.toLowerCase() !== sobject.toLowerCase()) continue
      if (failure.op && failure.op !== op) continue
      if (failure.times !== undefined && failure.used >= failure.times) continue
      if (failure.org) {
        const target = SAMPLE_ORGS.find((o) => o.username === failure.org || o.alias === failure.org) ?? findSimulatedOrg(failure.org)
        if (target?.username !== org) continue
      }
      if (!failure.match(row)) continue
      failure.used++
      return failure
    }
    return null
  }

  private runQuery(data: OrgData, text: string): { query: ParsedQuery; rows: Row[] } {
    let query: ParsedQuery
    try {
      const parsed = parseSoql(text)
      const object = this.object(parsed.object)
      query = bindQuery(parsed, object.summary.name, this.fieldsOf(data, object))
    } catch (error) {
      if (error instanceof SoqlError) throw new SampleDataError('invalid_query', error.message)
      throw error
    }
    const object = this.object(query.object)
    const types = new Map(this.fieldsOf(data, object).map((f) => [f.name, f.type]))
    const typeOf = (name: string) => types.get(name) ?? 'string'
    const rows: Row[] = []
    for (const row of this.table(data, object.summary.name).values()) {
      if (query.limit !== null && rows.length >= query.limit) break
      if (query.where === null || matchesWhere(query.where, row, typeOf)) rows.push(row)
    }
    return { query, rows }
  }

  /* ---------------------------------------------------------- seeding */

  private seed(username: string, env: SampleOrgKey, seq: number): OrgData {
    const data: OrgData = { username, env, seq, counter: 0, runningUserId: '', records: new Map(), deleted: new Set() }
    const user = this.object('User')
    const users = this.table(data, 'User')
    const people: Array<[string, string]> = [
      [username, 'Sample Admin'],
      [`sample-integration-${seq}@opendeploy.sample`, 'Integration User'],
    ]
    people.forEach(([name, label], i) => {
      const id = this.newId(data, user)
      users.set(toId15(id), {
        Id: id,
        Username: name,
        Name: label,
        Email: name,
        IsActive: 'true',
        CreatedDate: new Date(BASE_CREATED - 86_400_000 + i * 60_000).toISOString(),
      })
      if (i === 0) data.runningUserId = id
    })

    const offset = VARIANT_OFFSET[env]
    const accountIds = this.seedObject(data, 'Account', baseAccounts(), offset, [])
    this.seedObject(data, 'Contact', baseContacts(), offset, accountIds)
    this.seedObject(data, 'Opportunity', baseOpportunities(), offset, accountIds)
    this.seedObject(data, 'Project__c', baseProjects(), offset, accountIds)
    return data
  }

  /**
   * Adds the org's variant of `base` and returns the new id of each base
   * index (null when the record is missing in this org). `parents` are the
   * Account ids by base index; Account's own ParentId uses its new ids.
   */
  private seedObject(data: OrgData, sobject: string, base: BaseRecord[], offset: number | null, parents: (string | null)[]): (string | null)[] {
    const object = this.object(sobject)
    const fields = this.fieldsOf(data, object)
    const names = new Set(fields.map((f) => f.name))
    const table = this.table(data, sobject)
    const ids = base.map((_, i) => (variantOf(offset, i) === 'missing' ? null : this.newId(data, object)))
    const targets = sobject === 'Account' ? ids : parents

    const add = (record: BaseRecord, id: string, createdIndex: number, variant: Variant) => {
      const values = variant === 'different' ? DIFFERENT[sobject](record.values) : record.values
      const row: Row = {}
      for (const f of fields) row[f.name] = ''
      for (const [name, value] of Object.entries(values)) if (names.has(name)) row[name] = value
      for (const [name, index] of Object.entries(record.refs)) row[name] = index === null ? '' : (targets[index] ?? '')
      // A master-detail child cannot exist without its parent.
      if (fields.some((f) => f.relationshipOrder !== null && row[f.name] === '')) return
      row.Id = id
      if (names.has('OwnerId')) row.OwnerId = data.runningUserId
      row.CreatedDate = new Date(BASE_CREATED + createdIndex * 3_600_000).toISOString()
      table.set(toId15(id), row)
    }

    base.forEach((record, i) => {
      const id = ids[i]
      if (id) add(record, id, i, variantOf(offset, i))
    })
    const extra = EXTRA[sobject]
    if (offset !== null && extra) add(extra(data.env), this.newId(data, object), base.length, 'same')
    return ids
  }

  /* ---------------------------------------------------------- loading */

  private applyRow(
    data: OrgData,
    object: SampleObject,
    fields: SampleField[],
    op: IngestOp,
    columns: (SampleField | null)[],
    cells: string[],
    idColumn: number,
    externalColumn: number,
  ): RowOutcome {
    const table = this.table(data, object.summary.name)
    const rowId = idColumn >= 0 ? cells[idColumn].trim() : ''

    if (op === 'delete' || op === 'update') {
      if (rowId === '') return { kind: 'failed', id: '', error: fieldError('MISSING_ARGUMENT', 'Id not specified', 'Id') }
      const existing = SALESFORCE_ID.test(rowId) ? table.get(toId15(rowId)) : undefined
      if (!existing) return { kind: 'failed', id: rowId, error: this.missingRecordError(data, rowId) }
      if (op === 'delete') {
        this.deleteRecord(data, object.summary.name, existing.Id)
        return { kind: 'success', id: existing.Id, created: false }
      }
      return this.writeFields(data, fields, columns, cells, existing, false)
    }

    if (op === 'upsert') {
      const ext = columns[externalColumn]!
      const key = cells[externalColumn].trim()
      if (key === '' || key === NULL_CELL) {
        return { kind: 'failed', id: '', error: fieldError('MISSING_ARGUMENT', `${ext.name} not specified`, ext.name) }
      }
      const matches = [...table.values()].filter((row) => row[ext.name].toLowerCase() === key.toLowerCase())
      if (matches.length > 1) {
        return {
          kind: 'failed',
          id: '',
          error: fieldError('DUPLICATE_EXTERNAL_ID', `${ext.name}: more than one record found for external id field`, ext.name),
        }
      }
      if (matches.length === 1) return this.writeFields(data, fields, columns, cells, matches[0], false)
    }

    if (rowId !== '' && rowId !== NULL_CELL && op === 'insert') {
      return { kind: 'failed', id: '', error: fieldError('INVALID_FIELD_FOR_INSERT_UPDATE', 'Unable to create/update fields: Id', 'Id') }
    }
    const row: Row = {}
    for (const f of fields) row[f.name] = ''
    return this.writeFields(data, fields, columns, cells, row, true, object)
  }

  /**
   * Writes the uploaded cells into `target` (a new row when `create`), with
   * Bulk API 2.0 rules: a blank cell is null on create and unchanged on
   * update, and `#N/A` sets null. All checks run before anything changes.
   */
  private writeFields(
    data: OrgData,
    fields: SampleField[],
    columns: (SampleField | null)[],
    cells: string[],
    target: Row,
    create: boolean,
    object?: SampleObject,
  ): RowOutcome {
    const failedId = create ? '' : target.Id
    const next: Row = { ...target }
    for (let i = 0; i < columns.length; i++) {
      const f = columns[i]
      if (!f || f.name === 'Id') continue
      const cell = cells[i]
      if (cell === '' && !create) continue
      const value = cell === NULL_CELL ? '' : cell
      if (!(create ? f.createable : f.updateable)) {
        const unchanged = !create && sameValue(f, target[f.name], value)
        if (!unchanged && (create ? value !== '' : true)) {
          return { kind: 'failed', id: failedId, error: fieldError('INVALID_FIELD_FOR_INSERT_UPDATE', `Unable to create/update fields: ${f.name}`, f.name) }
        }
        continue
      }
      if (value === '') {
        next[f.name] = ''
        continue
      }
      const checked = this.checkValue(data, f, value)
      if (!checked.ok) return { kind: 'failed', id: failedId, error: checked.error }
      next[f.name] = checked.value
    }

    if (create) {
      if (next.OwnerId === '' && fields.some((f) => f.name === 'OwnerId')) next.OwnerId = data.runningUserId
      for (const f of fields) if (f.defaulted && f.type === 'boolean' && next[f.name] === '') next[f.name] = 'false'
    }
    const missing = fields.filter((f) => !f.nillable && !f.defaulted && f.name !== 'Id' && next[f.name] === '').map((f) => f.name)
    if (missing.length > 0) {
      return {
        kind: 'failed',
        id: failedId,
        error: fieldError('REQUIRED_FIELD_MISSING', `Required fields are missing: [${missing.join(', ')}]`, missing.join(', ')),
      }
    }

    if (create) {
      const id = this.newId(data, object!)
      next.Id = id
      next.CreatedDate = new Date().toISOString()
      this.table(data, object!.summary.name).set(toId15(id), next)
      return { kind: 'success', id, created: true }
    }
    Object.assign(target, next)
    return { kind: 'success', id: target.Id, created: false }
  }

  private checkValue(data: OrgData, f: SampleField, value: string): { ok: true; value: string } | { ok: false; error: string } {
    const bad = (code: string, message: string) => ({ ok: false as const, error: fieldError(code, message, f.name) })
    if (f.length !== null && value.length > f.length && f.type !== 'reference') {
      return bad('STRING_TOO_LONG', `${f.name}: data value too large (max length=${f.length})`)
    }
    switch (f.type) {
      case 'reference': {
        if (!SALESFORCE_ID.test(value)) return bad('MALFORMED_ID', `${f.name}: id value of incorrect type`)
        for (const parent of f.referenceTo) {
          const row = this.table(data, parent).get(toId15(value))
          if (row) return { ok: true, value: row.Id }
        }
        if (data.deleted.has(toId15(value))) return bad('ENTITY_IS_DELETED', 'entity is deleted')
        return bad('INVALID_CROSS_REFERENCE_KEY', `invalid cross reference id`)
      }
      case 'boolean': {
        const lower = value.toLowerCase()
        if (lower === 'true' || lower === '1') return { ok: true, value: 'true' }
        if (lower === 'false' || lower === '0') return { ok: true, value: 'false' }
        return bad('INVALID_TYPE_ON_FIELD_IN_RECORD', `${f.name}: value not of required type`)
      }
      case 'date':
        if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value))) {
          return bad('INVALID_TYPE_ON_FIELD_IN_RECORD', `${f.name}: value not of required type`)
        }
        return { ok: true, value }
      case 'datetime': {
        const time = Date.parse(value)
        if (Number.isNaN(time)) return bad('INVALID_TYPE_ON_FIELD_IN_RECORD', `${f.name}: value not of required type`)
        return { ok: true, value: new Date(time).toISOString() }
      }
      case 'email':
        if (!/^[^@\s]+@[^@\s]+$/.test(value)) return bad('INVALID_EMAIL_ADDRESS', `${f.name}: invalid email address`)
        return { ok: true, value }
      default:
        if (NUMERIC.has(f.type) && (value.trim() === '' || !Number.isFinite(Number(value)))) {
          return bad('INVALID_TYPE_ON_FIELD_IN_RECORD', `${f.name}: value not of required type`)
        }
        return { ok: true, value }
    }
  }

  private missingRecordError(data: OrgData, id: string): string {
    if (SALESFORCE_ID.test(id) && data.deleted.has(toId15(id))) return 'ENTITY_IS_DELETED:entity is deleted:--'
    if (!SALESFORCE_ID.test(id)) return fieldError('MALFORMED_ID', 'invalid id', 'Id')
    return 'INVALID_CROSS_REFERENCE_KEY:invalid cross reference id:--'
  }

  /** Deletes a record. Master-detail children are deleted too, and other lookups to it are cleared. */
  private deleteRecord(data: OrgData, sobject: string, id: string): void {
    const key = toId15(id)
    if (!this.table(data, sobject).delete(key)) return
    data.deleted.add(key)
    for (const child of OBJECTS) {
      const refs = this.fieldsOf(data, child).filter((f) => f.type === 'reference' && f.referenceTo.includes(sobject))
      if (refs.length === 0) continue
      for (const row of [...this.table(data, child.summary.name).values()]) {
        for (const f of refs) {
          if (row[f.name] === '' || toId15(row[f.name]) !== key) continue
          if (f.relationshipOrder !== null) this.deleteRecord(data, child.summary.name, row.Id)
          else if (f.nillable) row[f.name] = ''
        }
      }
    }
  }
}

function sameValue(f: FieldInfo, current: string, value: string): boolean {
  if (f.type === 'reference' || f.type === 'id') return current !== '' && value !== '' ? toId15(current) === toId15(value) : current === value
  return current === value
}

/** The 3-character suffix Salesforce adds to a 15-character id: one character per 5, from its upper-case letters. */
function idChecksum(id15: string): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ012345'
  let suffix = ''
  for (let chunk = 0; chunk < 3; chunk++) {
    let bits = 0
    for (let i = 0; i < 5; i++) {
      const c = id15[chunk * 5 + i]
      if (c >= 'A' && c <= 'Z') bits |= 1 << i
    }
    suffix += alphabet[bits]
  }
  return suffix
}

function hashString(text: string): number {
  let h = 2166136261
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}
