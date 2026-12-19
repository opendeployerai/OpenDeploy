/**
 * Data_Comparison helpers (Requirement 15; design "Comparison").
 *
 * `defaultMatchKey` picks the Match_Key a comparison starts with, and
 * `valuesEqual` decides whether a source value and a target value of one
 * Compared_Field are the same. `Id` is never a Compared_Field: it always
 * differs between orgs and is exported only to identify records.
 */
import { once } from 'node:events'
import { createReadStream } from 'node:fs'
import { rm, stat } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import type { Writable } from 'node:stream'
import { finished } from 'node:stream/promises'

import type { ScratchIndex, ScratchMapEntry, ScratchRow } from '../storage/scratch-index-types'
import type { DataMigrationStorage } from '../storage/types'
import { CsvWriter, openCsvFile } from './csv'
import { comparedFields as describedComparedFields, type FieldInfo, type FieldSelectionEntry } from './describe'
import type { JobWaiter, WaitOutcome } from './executor'
import { buildExportQuery, type DescribedObject } from './filter'
import { canonicalDateTime, canonicalNumber } from './fingerprint'
import { LIVE_READ, type DataGateway } from './gateway'
import { matchQuerySpec } from './lookups'
import type {
  ComparisonCategory,
  ComparisonObjectSpec,
  DataComparison,
  DataMigrationError,
  DataResult,
  JobRef,
  LookupRule,
  MaskingRule,
  MatchKey,
  PlanObject,
} from './types'
import {
  type Workspace,
  comparisonWorkspace,
  createWorkspaceWriteStream,
  ensureWorkspace,
  restrictWorkspaceModes,
  workspacePath,
} from './workspace'

const NUMERIC_TYPES = new Set(['int', 'long', 'double', 'currency', 'percent'])

/**
 * The default Match_Key of a Plan_Object (R15.4): its External_Id_Field when
 * the Operation is upsert, otherwise the ID_Map when it has entries for the
 * object between the two orgs, otherwise `null`. A `null` result means the
 * Local_User must choose an External_Id_Field or a Composite_Key (R15.5).
 */
export function defaultMatchKey(
  planObject: Pick<PlanObject, 'operation'>,
  idMapCount: number,
): MatchKey | null {
  if (planObject.operation.kind === 'upsert') {
    return { kind: 'external_id', field: planObject.operation.externalIdField }
  }
  if (idMapCount > 0) return { kind: 'id_map' }
  return null
}

/** The value compared for one cell: trimmed, then canonical for numbers and date-times. */
function comparable(type: string | null | undefined, value: string | null | undefined): string {
  const trimmed = (value ?? '').trim()
  if (trimmed.length === 0) return ''
  const kind = type?.toLowerCase()
  if (kind !== undefined && NUMERIC_TYPES.has(kind)) return canonicalNumber(trimmed) ?? trimmed
  if (kind === 'datetime') return canonicalDateTime(trimmed) ?? trimmed
  return trimmed
}

/**
 * Whether two values of a field of the given Salesforce type are equal (R15.11).
 * Blank and null are equal, text is trimmed, numbers compare by decimal value
 * (exactly, so values with more than 15 significant digits keep their
 * precision), and date-times compare as UTC instants. Values that do not parse
 * as their type are equal only when their trimmed strings are equal.
 */
export function valuesEqual(
  type: string | null | undefined,
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  return comparable(type, a) === comparable(type, b)
}

// ===========================================================================
// Comparison stages (R15.3, R15.7 to R15.10, R15.12 to R15.16)
//
// `runComparison` runs the stages of one Data_Comparison:
//
// - prepare: describes each object in both orgs, builds the export queries
//   with `buildExportQuery` (names must be in each org's describe, R13.10),
//   and creates the Comparison_Workspace folders.
// - export-both: starts `sf data export bulk` in both orgs for `Id`, the
//   Match_Key fields, and the Compared_Fields (R15.7). The target uses its own
//   filter when one is given, otherwise the source filter (R15.3). Match-by-
//   field Lookup_Rules also export `Id` and the match field of each referenced
//   object in both orgs. Every job is stored on the comparison as soon as it
//   starts, so a restart waits for the stored job instead of starting a new
//   one (R15.16). Only describe and export commands are run (R15.14).
// - index: per object, a fresh ScratchIndex (`index.db`) gets the ID_Map
//   entries and match maps the object needs, then both exports, streamed in
//   bounded batches (R15.15). Source lookup values are translated to target
//   ids while they are inserted; a value that cannot be translated is stored
//   as `null` and its field is "not comparable" for that record (R15.10).
// - categorize: duplicate keys first (R15.9), then the full outer join of
//   the non-duplicate keys, so every key gets exactly one category (R15.8).
//   Every key is written to `results/<i>.jsonl`, every different record with
//   its differing values to `diff/<i>.jsonl` (R15.12), and the category counts
//   to storage. The object's export files are deleted once its counts are
//   stored, and a restart skips objects that already have counts.
//
// JobRef encoding: comparison export jobs have `op = 'export'`, and `chunk`
// is `slot * 2` for the source org and `slot * 2 + 1` for the target org,
// where `slot` numbers the exports of the spec in order (each object's main
// export, then its match-rule exports).
//
// Record values are never logged and never put in error messages. They are
// only written to files inside the Comparison_Workspace.
// ===========================================================================

const ID_FIELD = 'Id'

/** Every Comparison_Category, in display order. */
export const COMPARISON_CATEGORIES: readonly ComparisonCategory[] = [
  'only_in_source',
  'only_in_target',
  'identical',
  'different',
  'duplicate_key',
]

/**
 * The Compared_Fields offered by default (R15.6): fields in both describes
 * with compatible types, without `Id` (it only identifies records) and
 * without fields that have a Masking_Rule. The Local_User may add masked
 * fields back.
 */
export function offeredComparedFields(
  selection: readonly FieldSelectionEntry[],
  maskingRules: Readonly<Record<string, MaskingRule>> = {},
): string[] {
  return describedComparedFields(selection).filter((name) => name !== ID_FIELD && !Object.hasOwn(maskingRules, name))
}

// ---------------------------------------------------------------------------
// Inputs

/** One org of a comparison: the username or alias commands run against, and its org id (ID_Map scope). */
export type ComparisonOrg = { org: string; orgId: string }

export type ComparisonContext = {
  source: ComparisonOrg
  target: ComparisonOrg
  /** Lookup_Rules of the plan, by object then field. Reference fields without a rule are translated through the ID_Map. */
  lookupRules?: Readonly<Record<string, Readonly<Record<string, LookupRule>>>>
}

export type ComparisonDeps = {
  gateway: DataGateway
  storage: Pick<DataMigrationStorage, 'dataComparisons' | 'idMap'>
  waiter: Pick<JobWaiter, 'wait'>
  /** Opens a fresh ScratchIndex file (wired to `openScratchIndex` by the composition root). */
  openIndex: (path: string) => ScratchIndex
  /** Defaults to the configured Data_Directory. */
  dataDir?: string
  signal?: AbortSignal
}

/** One line of `results/<i>.jsonl`: one record key. */
export type ComparisonResultLine = {
  /** The Match_Key value as shown to the Local_User; `''` for blank or unmapped keys. */
  key: string
  category: ComparisonCategory
  sourceId: string | null
  targetId: string | null
  /** Fields whose values differ. */
  fields: string[]
  /** Lookup fields whose source id could not be translated (R15.10). */
  notComparable: string[]
  /** Duplicate keys only: records with the key in each org. */
  sourceCount?: number
  targetCount?: number
}

/** One line of `diff/<i>.jsonl`: a different record and its differing values (R15.12). */
export type ComparisonDifference = {
  key: string
  sourceId: string
  targetId: string
  /** `source` is the value after lookup translation. */
  fields: { field: string; source: string; target: string }[]
}

// ---------------------------------------------------------------------------
// Plan of one comparison

type Side = 'src' | 'tgt'

type ExportTask = {
  slot: number
  side: Side
  object: string
  org: string
  query: string
  /** File name inside `export/`. */
  file: string
}

type MatchSource = { object: string; src: ExportTask; tgt: ExportTask }

type Translation =
  | { kind: 'id_map'; objects: string[] }
  | { kind: 'fixed'; targetId: string }
  | { kind: 'blank' }
  | { kind: 'match'; matchField: string; sources: MatchSource[] }

type ObjectPlan = {
  index: number
  spec: ComparisonObjectSpec
  object: string
  /** Match_Key fields (empty for `id_map`) and their source types. */
  keyFields: string[]
  keyTypes: (string | null)[]
  /** Compared_Fields without `Id`, and their source types. */
  fields: string[]
  types: (string | null)[]
  /** By field index; `null` for fields that are not lookups. */
  translations: (Translation | null)[]
  src: ExportTask
  tgt: ExportTask
}

class StopError extends Error {
  constructor(readonly kind: 'canceled' | 'detached') {
    super(kind)
  }
}

class ComparisonError extends Error {}

function errorText(error: unknown): string {
  const nested = (error as { error?: { message?: unknown } } | null)?.error?.message
  if (typeof nested === 'string' && nested) return nested
  if (error instanceof Error && error.message) return error.message
  return String(error)
}

function fail(error: DataMigrationError): never {
  throw new ComparisonError(error.message)
}

function unwrap<T>(result: DataResult<T>): T {
  if (!result.ok) fail(result.error)
  return result.value
}

function chunkOf(task: Pick<ExportTask, 'slot' | 'side'>): number {
  return task.slot * 2 + (task.side === 'tgt' ? 1 : 0)
}

function quoteSoql(value: string): string {
  return `'${value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`
}

function uniqueFields(names: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const name of names) {
    const key = name.toLowerCase()
    if (key === 'id' || seen.has(key)) continue
    seen.add(key)
    out.push(name)
  }
  return out
}

function fieldNamed(fields: readonly FieldInfo[], name: string): FieldInfo | undefined {
  const lower = name.toLowerCase()
  return fields.find((f) => f.name.toLowerCase() === lower)
}

async function planObjects(
  comparison: DataComparison,
  context: ComparisonContext,
  gateway: DataGateway,
): Promise<ObjectPlan[]> {
  const describes = new Map<string, FieldInfo[]>()
  const describe = async (org: string, object: string): Promise<DescribedObject & { fields: FieldInfo[] }> => {
    const key = `${org}\u0000${object.toLowerCase()}`
    let fields = describes.get(key)
    if (!fields) {
      // Comparison prepare reads describes from the orgs, not stored copies (org-metadata-cache R5.1).
      fields = await gateway.describe(org, object, LIVE_READ)
      describes.set(key, fields)
    }
    return { name: object, fields }
  }

  let slot = 0
  const plans: ObjectPlan[] = []
  for (const [index, spec] of comparison.spec.objects.entries()) {
    const object = spec.object
    const srcDescribe = await describe(context.source.org, object)
    const tgtDescribe = await describe(context.target.org, object)
    const keyFields =
      spec.matchKey.kind === 'id_map'
        ? []
        : spec.matchKey.kind === 'external_id'
          ? [spec.matchKey.field]
          : [...spec.matchKey.fields]
    const fields = uniqueFields(spec.comparedFields)
    const exported = uniqueFields([...keyFields, ...fields])
    const targetFilter = spec.targetFilter ?? spec.sourceFilter
    const mainSlot = slot++
    const task = (side: Side, query: string, s: number, obj: string, suffix = ''): ExportTask => ({
      slot: s,
      side,
      object: obj,
      org: side === 'src' ? context.source.org : context.target.org,
      query,
      file: `${s}${suffix}-${side}.csv`,
    })
    const src = task('src', unwrap(buildExportQuery(object, exported, spec.sourceFilter, srcDescribe)), mainSlot, object)
    const tgt = task('tgt', unwrap(buildExportQuery(object, exported, targetFilter, tgtDescribe)), mainSlot, object)

    const rules = context.lookupRules?.[object] ?? {}
    const translations: (Translation | null)[] = []
    for (const name of fields) {
      const info = fieldNamed(srcDescribe.fields, name)
      if (!info || info.type !== 'reference') {
        translations.push(null)
        continue
      }
      const rule = Object.hasOwn(rules, info.name) ? rules[info.name] : Object.hasOwn(rules, name) ? rules[name] : undefined
      if (!rule) translations.push({ kind: 'id_map', objects: [...new Set(info.referenceTo)] })
      else if (rule.kind === 'fixed') translations.push({ kind: 'fixed', targetId: rule.targetId })
      else if (rule.kind === 'blank') translations.push({ kind: 'blank' })
      else {
        const q = matchQuerySpec(object, info, rule)
        const filter = { condition: q.sobjectType ? `SobjectType = ${quoteSoql(q.sobjectType)}` : null, limit: null }
        const sources: MatchSource[] = []
        for (const ref of q.objects) {
          const s = slot++
          const refSrc = await describe(context.source.org, ref)
          const refTgt = await describe(context.target.org, ref)
          sources.push({
            object: ref,
            src: task('src', unwrap(buildExportQuery(ref, [q.matchField], filter, refSrc)), s, ref),
            tgt: task('tgt', unwrap(buildExportQuery(ref, [q.matchField], filter, refTgt)), s, ref),
          })
        }
        translations.push({ kind: 'match', matchField: q.matchField, sources })
      }
    }

    plans.push({
      index,
      spec,
      object,
      keyFields,
      keyTypes: keyFields.map((f) => fieldNamed(srcDescribe.fields, f)?.type ?? null),
      fields,
      types: fields.map((f) => fieldNamed(srcDescribe.fields, f)?.type ?? null),
      translations,
      src,
      tgt,
    })
  }
  return plans
}

function exportTasksOf(plan: ObjectPlan): ExportTask[] {
  const tasks = [plan.src, plan.tgt]
  for (const t of plan.translations) {
    if (t?.kind === 'match') for (const s of t.sources) tasks.push(s.src, s.tgt)
  }
  return tasks
}

// ---------------------------------------------------------------------------
// Files

/** Reads an export CSV; each row is returned as a case-insensitive column getter. Missing file: no rows. */
async function* exportRows(file: string): AsyncGenerator<(name: string) => string> {
  if (!(await fileExists(file))) return
  let columns: Map<string, number> | null = null
  for await (const row of openCsvFile(file)) {
    if (columns === null) {
      columns = new Map(row.map((name, i) => [name.toLowerCase(), i] as const))
      continue
    }
    if (row.length === 1 && row[0] === '') continue
    const cols = columns
    yield (name) => {
      const i = cols.get(name.toLowerCase())
      return i === undefined ? '' : (row[i] ?? '')
    }
  }
}

async function fileExists(file: string): Promise<boolean> {
  try {
    return (await stat(file)).isFile()
  } catch {
    return false
  }
}

class JsonLineWriter {
  constructor(private readonly stream: Writable) {}

  async write(value: unknown): Promise<void> {
    if (!this.stream.write(`${JSON.stringify(value)}\n`, 'utf8')) await once(this.stream, 'drain')
  }

  async end(): Promise<void> {
    this.stream.end()
    await finished(this.stream)
  }
}

async function* readJsonLines<T>(file: string): AsyncGenerator<T> {
  if (!(await fileExists(file))) return
  const input = createReadStream(file, { encoding: 'utf8' })
  const lines = createInterface({ input, crlfDelay: Infinity })
  try {
    for await (const text of lines) {
      if (text.trim() === '') continue
      yield JSON.parse(text) as T
    }
  } finally {
    lines.close()
    input.destroy()
  }
}

const exportPath = (ws: Workspace, task: ExportTask) => workspacePath(ws, 'export', task.file)
const resultsPath = (ws: Workspace, index: number) => workspacePath(ws, 'results', `${index}.jsonl`)
const diffPath = (ws: Workspace, index: number) => workspacePath(ws, 'diff', `${index}.jsonl`)

// ---------------------------------------------------------------------------
// Keys and values

const BLANK_KEY = 'blank:'
const UNMAPPED_KEY = 'unmapped:'
const VALUE_KEY = 'k:'

function comparableKey(type: string | null, value: string): string {
  const trimmed = value.trim()
  if (trimmed === '') return ''
  const kind = type?.toLowerCase()
  if (kind !== undefined && NUMERIC_TYPES.has(kind)) return canonicalNumber(trimmed) ?? trimmed
  if (kind === 'datetime') return canonicalDateTime(trimmed) ?? trimmed
  return trimmed
}

/** The ScratchIndex key of an exported record. Blank keys are unique per record, so they never match or collide. */
function recordKey(plan: ObjectPlan, get: (name: string) => string, id: string): string {
  if (plan.keyFields.length === 0) return id
  const values = plan.keyFields.map((f, i) => comparableKey(plan.keyTypes[i], get(f)))
  if (values.every((v) => v === '')) return `${BLANK_KEY}${id}`
  return `${VALUE_KEY}${plan.keyFields.length === 1 ? values[0] : JSON.stringify(values)}`
}

function displayKey(key: string): string {
  if (key.startsWith(VALUE_KEY)) return key.slice(VALUE_KEY.length)
  if (key.startsWith(BLANK_KEY) || key.startsWith(UNMAPPED_KEY)) return ''
  return key
}

const ID_LENGTHS = new Set([15, 18])

/** Field equality after lookup translation: ids compare on their 15-character form. */
function fieldEqual(type: string | null, a: string, b: string): boolean {
  if (type?.toLowerCase() === 'reference') {
    const x = a.trim()
    const y = b.trim()
    if (x === y) return true
    return ID_LENGTHS.has(x.length) && ID_LENGTHS.has(y.length) && x.slice(0, 15) === y.slice(0, 15)
  }
  return valuesEqual(type, a, b)
}

const matchTargetKey = (field: number, key: string) => `mt:${field}:${key}`
const matchSourceKey = (field: number, sourceId: string) => `m:${field}:${sourceId}`
const ambiguousSet = (field: number) => `mamb:${field}`

/** Translates one source lookup value; `null` when it cannot be translated (R15.10). */
function translate(index: ScratchIndex, translation: Translation, field: number, value: string): string | null {
  const trimmed = value.trim()
  if (trimmed === '') return ''
  switch (translation.kind) {
    case 'fixed':
      return translation.targetId
    case 'blank':
      return ''
    case 'id_map':
      return index.lookupMap(trimmed)
    case 'match':
      return index.lookupMap(matchSourceKey(field, trimmed))
  }
}

// ---------------------------------------------------------------------------
// Stages

function isFinal(status: DataComparison['status']): boolean {
  return status === 'succeeded' || status === 'failed' || status === 'canceled'
}

function emptyCounts(): Record<ComparisonCategory, number> {
  return { only_in_source: 0, only_in_target: 0, identical: 0, different: 0, duplicate_key: 0 }
}

/**
 * Runs, or resumes after a restart, the stages of a Data_Comparison and
 * returns it as stored at the end. A comparison already at a final status is
 * returned unchanged. When the JobWaiter detaches (the Monitor_Lease was
 * lost), it returns without changing the status, so the next holder resumes.
 */
export async function runComparison(
  comparisonId: string,
  context: ComparisonContext,
  deps: ComparisonDeps,
): Promise<DataComparison> {
  const store = deps.storage.dataComparisons
  let comparison = await store.get(comparisonId)
  if (!comparison) throw new ComparisonError(`No Data_Comparison has the id ${comparisonId}.`)
  if (isFinal(comparison.status)) return comparison

  const ws = comparisonWorkspace(comparison.id, deps.dataDir)
  const signal = deps.signal
  const checkSignal = () => {
    if (signal?.aborted) throw new StopError('canceled')
  }

  // Serializes the comparison's read-modify-write updates (jobs, counts).
  let chain: Promise<unknown> = Promise.resolve()
  const update = (patch: Parameters<typeof store.update>[1]): Promise<DataComparison> => {
    const next = chain.then(() => store.update(comparisonId, patch))
    chain = next.catch(() => undefined)
    return next.then((c) => (comparison = c))
  }

  try {
    await update({ status: 'running', stage: 'prepare' })
    await ensureWorkspace(ws, 'export', 'results', 'diff')
    const plans = await planObjects(comparison, context, deps.gateway)
    const done = () => comparison?.counts ?? {}
    const pending = plans.filter((p) => !Object.hasOwn(done(), p.object))

    checkSignal()
    await update({ stage: 'export-both' })
    await exportAll(pending.flatMap(exportTasksOf), ws, deps, () => comparison as DataComparison, update)

    for (const plan of pending) {
      checkSignal()
      const counts = await indexAndCategorize(plan, comparison as DataComparison, context, ws, deps, update)
      await update({ counts: { ...done(), [plan.object]: counts } })
      for (const task of exportTasksOf(plan)) await rm(await exportPath(ws, task), { force: true })
    }

    await rm(await workspacePath(ws, 'export'), { recursive: true, force: true })
    return await update({ status: 'succeeded', stage: 'finish', errorMessage: null })
  } catch (error) {
    if (error instanceof StopError) {
      if (error.kind === 'detached') return (await store.get(comparisonId)) ?? comparison
      return await update({ status: 'canceled' })
    }
    return await update({ status: 'failed', errorMessage: errorText(error) })
  }
}

async function exportAll(
  tasks: readonly ExportTask[],
  ws: Workspace,
  deps: ComparisonDeps,
  current: () => DataComparison,
  update: (patch: { jobs: JobRef[] }) => Promise<DataComparison>,
): Promise<void> {
  const putJob = (job: JobRef) => {
    const jobs = current().jobs
    const same = (j: JobRef) => j.op === 'export' && j.chunk === job.chunk && j.org === job.org
    return update({ jobs: jobs.some(same) ? jobs.map((j) => (same(j) ? job : j)) : [...jobs, job] })
  }

  const waits: Promise<{ task: ExportTask; outcome: WaitOutcome }>[] = []
  for (const task of tasks) {
    const file = await exportPath(ws, task)
    const stored = current().jobs.find((j) => j.op === 'export' && j.org === task.org && j.chunk === chunkOf(task))
    if (stored?.state === 'done' && (await fileExists(file))) continue
    let job: JobRef
    if (stored && stored.state !== 'failed') {
      job = stored
    } else {
      if (deps.signal?.aborted) throw new StopError('canceled')
      const { jobId } = await deps.gateway.startExport({ org: task.org, query: task.query, outputFile: file })
      job = { jobId, op: 'export', org: task.org, chunk: chunkOf(task), state: 'running' }
      await putJob(job)
    }
    const started = job
    waits.push(
      deps.waiter.wait(started, { signal: deps.signal }).then(async (outcome) => {
        if (outcome.state === 'done' || outcome.state === 'failed') {
          await putJob({ ...started, state: outcome.state === 'done' ? 'done' : 'failed' })
        }
        return { task, outcome }
      }),
    )
  }

  const results = await Promise.all(waits)
  await restrictWorkspaceModes(ws)
  for (const { outcome } of results) if (outcome.state === 'detached') throw new StopError('detached')
  for (const { outcome } of results) if (outcome.state === 'canceled') throw new StopError('canceled')
  for (const { task, outcome } of results) {
    if (outcome.state === 'failed') {
      const org = task.side === 'src' ? 'source' : 'target'
      throw new ComparisonError(`The export of ${task.object} from the ${org} org failed: ${outcome.message}`)
    }
  }
}

async function* idMapEntries(
  deps: ComparisonDeps,
  comparison: DataComparison,
  context: ComparisonContext,
  object: string,
): AsyncGenerator<ScratchMapEntry> {
  const scope = {
    mode: comparison.mode,
    sourceOrgId: context.source.orgId,
    targetOrgId: context.target.orgId,
    object,
  }
  for await (const entry of deps.storage.idMap.forObject(scope)) {
    yield { sourceId: entry.sourceId, targetId: entry.targetId }
  }
}

/** Builds the source id to target id entries of a match-by-field Lookup_Rule in `index` (R15.10). */
async function loadMatchMap(index: ScratchIndex, ws: Workspace, field: number, t: Extract<Translation, { kind: 'match' }>) {
  const keyOf = (object: string, value: string) => `${object}\u0000${value}`
  // Pass 1: match value to target id (the last one wins).
  for (const source of t.sources) {
    const file = await exportPath(ws, source.tgt)
    await index.insertMap(
      (async function* () {
        for await (const get of exportRows(file)) {
          const value = get(t.matchField)
          if (value.trim() === '') continue
          yield { sourceId: matchTargetKey(field, keyOf(source.object, value)), targetId: get(ID_FIELD) }
        }
      })(),
    )
  }
  // Pass 2: a value held by another target record too is ambiguous.
  for (const source of t.sources) {
    const file = await exportPath(ws, source.tgt)
    await index.addIds(
      ambiguousSet(field),
      (async function* () {
        for await (const get of exportRows(file)) {
          const value = get(t.matchField)
          if (value.trim() === '') continue
          const key = keyOf(source.object, value)
          if (index.lookupMap(matchTargetKey(field, key)) !== get(ID_FIELD)) yield key
        }
      })(),
    )
  }
  // Source records with exactly one target match.
  for (const source of t.sources) {
    const file = await exportPath(ws, source.src)
    await index.insertMap(
      (async function* () {
        for await (const get of exportRows(file)) {
          const value = get(t.matchField)
          if (value.trim() === '') continue
          const key = keyOf(source.object, value)
          if (index.hasId(ambiguousSet(field), key)) continue
          const targetId = index.lookupMap(matchTargetKey(field, key))
          if (targetId !== null) yield { sourceId: matchSourceKey(field, get(ID_FIELD)), targetId }
        }
      })(),
    )
  }
}

async function* scratchRows(
  plan: ObjectPlan,
  file: string,
  side: Side,
  index: ScratchIndex,
): AsyncGenerator<ScratchRow> {
  for await (const get of exportRows(file)) {
    const id = get(ID_FIELD)
    const vals = plan.fields.map((f, i) => {
      const value = get(f)
      const translation = plan.translations[i]
      return side === 'src' && translation ? translate(index, translation, i, value) : value
    })
    yield { key: recordKey(plan, get, id), id, vals: JSON.stringify(vals) }
  }
}

async function indexAndCategorize(
  plan: ObjectPlan,
  comparison: DataComparison,
  context: ComparisonContext,
  ws: Workspace,
  deps: ComparisonDeps,
  update: (patch: { stage: 'index' | 'categorize' }) => Promise<DataComparison>,
): Promise<Record<ComparisonCategory, number>> {
  await update({ stage: 'index' })
  const index = deps.openIndex(await workspacePath(ws, 'index.db'))
  try {
    const mapObjects = new Set<string>()
    if (plan.spec.matchKey.kind === 'id_map') mapObjects.add(plan.object)
    for (const t of plan.translations) if (t?.kind === 'id_map') for (const o of t.objects) mapObjects.add(o)
    for (const object of mapObjects) await index.insertMap(idMapEntries(deps, comparison, context, object))
    for (const [i, t] of plan.translations.entries()) if (t?.kind === 'match') await loadMatchMap(index, ws, i, t)

    await index.insert('src', scratchRows(plan, await exportPath(ws, plan.src), 'src', index))
    await index.insert('tgt', scratchRows(plan, await exportPath(ws, plan.tgt), 'tgt', index))
    if (plan.spec.matchKey.kind === 'id_map') index.rekeySourceThroughMap()
    if (deps.signal?.aborted) throw new StopError('canceled')

    await update({ stage: 'categorize' })
    return await categorize(plan, index, ws, deps.signal)
  } finally {
    index.close()
  }
}

async function categorize(
  plan: ObjectPlan,
  index: ScratchIndex,
  ws: Workspace,
  signal: AbortSignal | undefined,
): Promise<Record<ComparisonCategory, number>> {
  const counts = emptyCounts()
  const results = new JsonLineWriter((await createWorkspaceWriteStream(ws, `results/${plan.index}.jsonl`)).stream)
  const diff = new JsonLineWriter((await createWorkspaceWriteStream(ws, `diff/${plan.index}.jsonl`)).stream)
  try {
    for (const dup of index.duplicateKeys()) {
      counts.duplicate_key++
      const dupLine: ComparisonResultLine = {
        ...line(displayKey(dup.key), 'duplicate_key', null, null),
        sourceCount: dup.srcCount,
        targetCount: dup.tgtCount,
      }
      await results.write(dupLine)
    }

    let seen = 0
    for (const row of index.join()) {
      if (++seen % 10_000 === 0 && signal?.aborted) throw new StopError('canceled')
      const key = displayKey(row.key)
      if (!row.tgt) {
        counts.only_in_source++
        await results.write(line(key, 'only_in_source', row.src?.id ?? null, null))
        continue
      }
      if (!row.src) {
        counts.only_in_target++
        await results.write(line(key, 'only_in_target', null, row.tgt.id))
        continue
      }
      const source = JSON.parse(row.src.vals) as (string | null)[]
      const target = JSON.parse(row.tgt.vals) as string[]
      const differing: ComparisonDifference['fields'] = []
      const notComparable: string[] = []
      for (const [i, field] of plan.fields.entries()) {
        const s = source[i]
        const t = target[i] ?? ''
        if (s === null || s === undefined) notComparable.push(field)
        else if (!fieldEqual(plan.types[i], s, t)) differing.push({ field, source: s, target: t })
      }
      const category: ComparisonCategory = differing.length > 0 ? 'different' : 'identical'
      counts[category]++
      await results.write({
        ...line(key, category, row.src.id, row.tgt.id),
        fields: differing.map((d) => d.field),
        notComparable,
      })
      if (differing.length > 0) {
        const difference: ComparisonDifference = { key, sourceId: row.src.id, targetId: row.tgt.id, fields: differing }
        await diff.write(difference)
      }
    }
  } finally {
    await results.end()
    await diff.end()
  }
  return counts
}

function line(
  key: string,
  category: ComparisonCategory,
  sourceId: string | null,
  targetId: string | null,
): ComparisonResultLine {
  return { key, category, sourceId, targetId, fields: [], notComparable: [] }
}

// ---------------------------------------------------------------------------
// Reading results

export type ComparisonReadDeps = {
  storage: Pick<DataMigrationStorage, 'dataComparisons'>
  dataDir?: string
}

function notFound(message: string): DataResult<never> {
  return { ok: false, error: { code: 'not_found', message } }
}

async function finishedComparison(deps: ComparisonReadDeps, comparisonId: string): Promise<DataResult<DataComparison>> {
  const comparison = await deps.storage.dataComparisons.get(comparisonId)
  if (!comparison) return notFound('The Data_Comparison does not exist.')
  if (comparison.status !== 'succeeded') return notFound('The Data_Comparison has no results: it has not finished successfully.')
  return { ok: true, value: comparison }
}

/**
 * Streams the `results/<index>.jsonl` lines of one object of a comparison,
 * in the order they were written. A missing file yields no lines.
 */
export async function* readComparisonResults(
  comparison: Pick<DataComparison, 'id'>,
  index: number,
  dataDir?: string,
): AsyncGenerator<ComparisonResultLine> {
  const ws = comparisonWorkspace(comparison.id, dataDir)
  yield* readJsonLines<ComparisonResultLine>(await resultsPath(ws, index))
}

/** The CSV columns of a comparison export (R15.13). */
export const COMPARISON_CSV_HEADER = ['Object', 'Match_Key', 'Category', 'Source_Id', 'Target_Id', 'Differing_Fields'] as const

/**
 * Writes `comparison.csv` in the Comparison_Workspace: one row per record key
 * with its object, Match_Key value, Comparison_Category, source and target
 * record ids, and the differing field names separated by `;` (R15.13).
 * Streams the results files, so memory stays bounded.
 */
export async function exportComparisonCsv(
  deps: ComparisonReadDeps,
  comparisonId: string,
): Promise<DataResult<{ path: string; rows: number }>> {
  const found = await finishedComparison(deps, comparisonId)
  if (!found.ok) return found
  const comparison = found.value
  const ws = comparisonWorkspace(comparison.id, deps.dataDir)
  await ensureWorkspace(ws)
  const { path, stream } = await createWorkspaceWriteStream(ws, 'comparison.csv')
  const writer = new CsvWriter(stream)
  let rows = 0
  try {
    await writer.writeRow(COMPARISON_CSV_HEADER)
    for (const [index, spec] of comparison.spec.objects.entries()) {
      for await (const r of readJsonLines<ComparisonResultLine>(await resultsPath(ws, index))) {
        await writer.writeRow([spec.object, r.key, r.category, r.sourceId ?? '', r.targetId ?? '', r.fields.join(';')])
        rows++
      }
    }
  } finally {
    await writer.end()
  }
  return { ok: true, value: { path, rows } }
}

/**
 * One page of the different records of one object, with the source and
 * target values of each differing field (R15.12). Reads the diff file as a
 * stream and keeps only the page in memory.
 */
export async function readComparisonDifferences(
  deps: ComparisonReadDeps,
  comparisonId: string,
  object: string,
  page: { offset: number; limit: number },
): Promise<DataResult<{ items: ComparisonDifference[]; hasMore: boolean }>> {
  const found = await finishedComparison(deps, comparisonId)
  if (!found.ok) return found
  const index = found.value.spec.objects.findIndex((o) => o.object === object)
  if (index < 0) return notFound(`The Data_Comparison does not compare ${object}.`)
  const ws = comparisonWorkspace(found.value.id, deps.dataDir)
  const offset = Math.max(0, Math.floor(page.offset))
  const limit = Math.max(1, Math.floor(page.limit))
  const items: ComparisonDifference[] = []
  let n = 0
  for await (const d of readJsonLines<ComparisonDifference>(await diffPath(ws, index))) {
    if (n++ < offset) continue
    if (items.length === limit) return { ok: true, value: { items, hasMore: true } }
    items.push(d)
  }
  return { ok: true, value: { items, hasMore: false } }
}
