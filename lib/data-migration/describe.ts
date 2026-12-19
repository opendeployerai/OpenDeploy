/**
 * Describe and selection (design: "Describe and selection").
 *
 * Pure functions over `sf sobject list` and `sf sobject describe` output:
 * which objects a Migration_Plan may offer (R2.1, R2.2), which fields can be
 * selected and why not (R2.4 to R2.6), and which fields a Data_Comparison may
 * compare (R15.6). Nothing here runs a command or touches the file system.
 *
 * `SObjectSummary` and `FieldInfo` are defined here so `gateway.ts` can
 * re-export them as part of the `DataGateway` contract.
 */

export type SObjectSummary = {
  name: string
  label: string
  /**
   * Whether the object is custom (org-metadata-cache R4.1). Absent when the
   * CLI output did not report it, and on Object_Lists stored before it was kept.
   */
  custom?: boolean
  createable: boolean
  queryable: boolean
}

export type FieldInfo = {
  name: string
  type: string
  length: number | null
  createable: boolean
  updateable: boolean
  nillable: boolean
  externalId: boolean
  referenceTo: string[]
  /** 0 or 1 for master-detail fields, null for everything else. */
  relationshipOrder: number | null
}

/** Thrown when CLI output does not have the expected shape. The CLI gateway maps it to its own error. */
export class DescribeParseError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DescribeParseError'
  }
}

/* ------------------------------------------------------------ helpers */

type JsonRecord = Record<string, unknown>

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null
}

function bool(value: unknown): boolean {
  return value === true || value === 'true'
}

/** A reported flag, or null when the output does not carry it. */
function optionalBool(value: unknown): boolean | null {
  if (value === true || value === 'true') return true
  if (value === false || value === 'false') return false
  return null
}

/** The object-level fields of a describe-global entry or a describe result. */
function summaryOf(name: string, raw: JsonRecord): SObjectSummary {
  const custom = optionalBool(raw.custom)
  return {
    name,
    label: str(raw.label) ?? name,
    ...(custom === null ? {} : { custom }),
    createable: bool(raw.createable),
    queryable: bool(raw.queryable),
  }
}

/** Salesforce object and field API names: a letter, then letters, digits, and underscores. */
const API_NAME = /^[A-Za-z][A-Za-z0-9_]*$/

export function isApiName(value: string): boolean {
  return API_NAME.test(value)
}

/* ------------------------------------------------------------ parsers */

/**
 * The object names from `sf sobject list --sobject all --json`. The CLI
 * returns a string array as `result`. Names that are not valid API names
 * are dropped, and duplicates are removed (first wins).
 */
export function parseSObjectList(result: unknown): string[] {
  if (!Array.isArray(result)) throw new DescribeParseError('`sf sobject list` returned an unexpected result.')
  const seen = new Set<string>()
  for (const item of result) {
    const name = str(item)
    if (name && isApiName(name)) seen.add(name)
  }
  return [...seen]
}

/**
 * The Object_List from a describe-global response, the body of
 * `sf api request rest /services/data/vXX.X/sobjects` (org-metadata-cache
 * R4.1): `{ sobjects: [{ name, label, custom, createable, queryable, ... }] }`.
 * Entries without a valid API name are dropped and duplicates removed (first
 * wins), as `parseSObjectList` does. The `custom` flag is kept when the entry
 * reports it.
 */
export function parseDescribeGlobal(raw: unknown): SObjectSummary[] {
  if (!isRecord(raw) || !Array.isArray(raw.sobjects)) {
    throw new DescribeParseError('The describe-global response has no object list.')
  }
  const byName = new Map<string, SObjectSummary>()
  for (const entry of raw.sobjects) {
    if (!isRecord(entry)) continue
    const name = str(entry.name)
    if (!name || !isApiName(name) || byName.has(name)) continue
    byName.set(name, summaryOf(name, entry))
  }
  return [...byName.values()]
}

/** The object-level flags from `sf sobject describe --json`. */
export function parseSObjectSummary(result: unknown): SObjectSummary {
  if (!isRecord(result)) throw new DescribeParseError('`sf sobject describe` returned an unexpected result.')
  const name = str(result.name)
  if (!name || !isApiName(name)) throw new DescribeParseError('`sf sobject describe` returned no object name.')
  return summaryOf(name, result)
}

/**
 * The Field_Describe from `sf sobject describe --json` (R2.3). Fields
 * without a valid API name are dropped. `length` is null when Salesforce
 * reports no positive length (non-text types report 0).
 */
export function parseFieldDescribe(result: unknown): FieldInfo[] {
  if (!isRecord(result) || !Array.isArray(result.fields)) {
    throw new DescribeParseError('`sf sobject describe` returned no field list.')
  }
  const byName = new Map<string, FieldInfo>()
  for (const raw of result.fields) {
    if (!isRecord(raw)) continue
    const name = str(raw.name)
    if (!name || !isApiName(name) || byName.has(name)) continue
    const length = typeof raw.length === 'number' && Number.isInteger(raw.length) && raw.length > 0 ? raw.length : null
    const order = raw.relationshipOrder
    byName.set(name, {
      name,
      type: str(raw.type) ?? 'anyType',
      length,
      createable: bool(raw.createable),
      updateable: bool(raw.updateable),
      nillable: bool(raw.nillable),
      externalId: bool(raw.externalId),
      referenceTo: Array.isArray(raw.referenceTo)
        ? raw.referenceTo.filter((r): r is string => typeof r === 'string' && isApiName(r))
        : [],
      relationshipOrder: typeof order === 'number' && Number.isInteger(order) ? order : null,
    })
  }
  return [...byName.values()]
}

/* ---------------------------------------------------- offered objects */

/** Objects never offered as Plan_Objects (R2.2). */
export const EXCLUDED_OBJECTS: ReadonlySet<string> = new Set([
  'User',
  'Group',
  'RecordType',
  'Profile',
  'PermissionSet',
  'ContentVersion',
  'ContentDocument',
  'Attachment',
  'Document',
])

/** API name suffixes never offered as Plan_Objects (R2.2). */
export const EXCLUDED_SUFFIXES: readonly string[] = ['__mdt', '__e', '__b', '__x', 'History', 'Share', 'Feed']

export function isExcludedObject(name: string): boolean {
  return EXCLUDED_OBJECTS.has(name) || EXCLUDED_SUFFIXES.some((suffix) => name.endsWith(suffix))
}

/**
 * The objects a Plan_Object may name: present in both orgs, queryable in the
 * source, createable in the target, and not excluded (R2.1, R2.2). Returns
 * the source summaries in source order, one per name.
 */
export function offeredObjects(src: readonly SObjectSummary[], tgt: readonly SObjectSummary[]): SObjectSummary[] {
  const targetCreateable = new Set(tgt.filter((t) => t.createable).map((t) => t.name))
  const seen = new Set<string>()
  const offered: SObjectSummary[] = []
  for (const s of src) {
    if (seen.has(s.name)) continue
    seen.add(s.name)
    if (s.queryable && targetCreateable.has(s.name) && !isExcludedObject(s.name)) offered.push(s)
  }
  return offered
}

/* ------------------------------------------------- type compatibility */

/**
 * For each source type, the other target types that accept its values
 * without conversion. The same type is always compatible, except
 * `reference`, which also needs overlapping `referenceTo` lists.
 */
export const COMPATIBLE: Readonly<Record<string, readonly string[]>> = {
  string: ['string', 'textarea'],
  email: ['email', 'string', 'textarea'],
  phone: ['phone', 'string', 'textarea'],
  url: ['url', 'string', 'textarea'],
  picklist: ['picklist', 'string', 'textarea'],
  int: ['int', 'double', 'currency', 'percent'],
  double: ['double', 'int', 'currency', 'percent'],
  currency: ['currency', 'int', 'double', 'percent'],
  percent: ['percent', 'int', 'double', 'currency'],
  reference: ['reference'],
}

/** Whether a source field's values can be written to the target field as they are. */
export function isCompatible(src: FieldInfo, tgt: FieldInfo): boolean {
  if (src.type === 'reference' || tgt.type === 'reference') {
    if (src.type !== tgt.type) return false
    const targets = new Set(tgt.referenceTo)
    return src.referenceTo.some((r) => targets.has(r))
  }
  if (src.type === tgt.type) return true
  return COMPATIBLE[src.type]?.includes(tgt.type) ?? false
}

/* ---------------------------------------------------- field selection */

export type FieldStatus = 'selectable' | 'not_createable' | 'incompatible' | 'source_only' | 'target_only'

export type FieldSelectionEntry = {
  name: string
  status: FieldStatus
  /** Why the field cannot be selected, or null when it is selectable (R2.5). */
  reason: string | null
  source: FieldInfo | null
  target: FieldInfo | null
}

/**
 * One status for every field name in either describe (R2.4 to R2.6).
 * Precedence: missing on one side, then incompatible type, then not
 * createable in the target. So `not_createable` always means the types are
 * compatible. Entries are sorted by field name.
 */
export function fieldSelection(src: readonly FieldInfo[], tgt: readonly FieldInfo[]): FieldSelectionEntry[] {
  const sourceByName = new Map<string, FieldInfo>()
  for (const f of src) if (!sourceByName.has(f.name)) sourceByName.set(f.name, f)
  const targetByName = new Map<string, FieldInfo>()
  for (const f of tgt) if (!targetByName.has(f.name)) targetByName.set(f.name, f)

  const names = [...new Set([...sourceByName.keys(), ...targetByName.keys()])].sort()
  return names.map((name) => {
    const source = sourceByName.get(name) ?? null
    const target = targetByName.get(name) ?? null
    return { name, source, target, ...classify(source, target) }
  })
}

function classify(source: FieldInfo | null, target: FieldInfo | null): { status: FieldStatus; reason: string | null } {
  if (!target) return { status: 'source_only', reason: 'The field does not exist in the target org.' }
  if (!source) return { status: 'target_only', reason: 'The field does not exist in the source org.' }
  if (!isCompatible(source, target)) {
    const reason =
      source.type === 'reference' && target.type === 'reference'
        ? `The field references ${listOrNone(source.referenceTo)} in the source org and ${listOrNone(target.referenceTo)} in the target org.`
        : `The source type ${source.type} cannot be loaded into the target type ${target.type}.`
    return { status: 'incompatible', reason }
  }
  if (!target.createable) return { status: 'not_createable', reason: 'The field is not createable in the target org.' }
  return { status: 'selectable', reason: null }
}

function listOrNone(names: readonly string[]): string {
  return names.length === 0 ? 'no object' : names.join(', ')
}

/** The fields a new Plan_Object starts with: every selectable field except `Id` (R2.4). */
export function preselectedFields(selection: readonly FieldSelectionEntry[]): string[] {
  return selection.filter((e) => e.status === 'selectable' && e.name !== 'Id').map((e) => e.name)
}

/**
 * The fields a Data_Comparison may compare: in both describes with
 * compatible types, whether or not they are createable (R15.6). Masking
 * exclusions are applied by the caller.
 */
export function comparedFields(selection: readonly FieldSelectionEntry[]): string[] {
  return selection.filter((e) => e.status === 'selectable' || e.status === 'not_createable').map((e) => e.name)
}
