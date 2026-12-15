/**
 * Browser-safe helpers for the Compare tab of the Data_Migration_Screen
 * (task 14.4). Pure functions and constants only: nothing here imports CLI,
 * file system, or server modules, so client components and tests can use it.
 */

import { DATA_COMPARISONS_ENDPOINT } from './screen-view'
import type { ComparisonCategory, ComparisonStatus, MatchKey, SoqlFilter } from './types'

// ---------------------------------------------------------------------------
// Endpoints

export const DATA_OBJECTS_ENDPOINT = '/api/data/objects'
export const DATA_DESCRIBE_ENDPOINT = '/api/data/describe'

/** The page size the Compare tab asks for. The server clamps it to 1..200. */
export const DIFFERENCES_PAGE_SIZE = 50

/** How often an open comparison is read while it is pending or running. */
export const COMPARISON_ACTIVE_REFRESH_MS = 2_000

export type DifferencesQuery = { object?: string | null; offset?: number; limit?: number }

export function comparisonEndpoint(id: string, query: DifferencesQuery = {}): string {
  const params = new URLSearchParams()
  if (query.object) params.set('object', query.object)
  if (query.offset !== undefined && query.offset > 0) params.set('offset', String(query.offset))
  if (query.limit !== undefined) params.set('limit', String(query.limit))
  const search = params.toString()
  return `${DATA_COMPARISONS_ENDPOINT}/${encodeURIComponent(id)}${search ? `?${search}` : ''}`
}

export function comparisonExportEndpoint(id: string): string {
  return `${DATA_COMPARISONS_ENDPOINT}/${encodeURIComponent(id)}/export`
}

export function comparisonCopyEndpoint(id: string): string {
  return `${DATA_COMPARISONS_ENDPOINT}/${encodeURIComponent(id)}/copy`
}

export function offeredObjectsEndpoint(sourceEnvId: string, targetEnvId: string): string {
  return `${DATA_OBJECTS_ENDPOINT}?${new URLSearchParams({ source: sourceEnvId, target: targetEnvId })}`
}

export function describeEndpoint(sourceEnvId: string, targetEnvId: string, object: string): string {
  return `${DATA_DESCRIBE_ENDPOINT}?${new URLSearchParams({ source: sourceEnvId, target: targetEnvId, object })}`
}

// ---------------------------------------------------------------------------
// Status and categories

/** Every Comparison_Category in display order (the same order as `compare.ts`). */
export const COMPARISON_CATEGORY_ORDER: readonly ComparisonCategory[] = [
  'only_in_source',
  'only_in_target',
  'identical',
  'different',
  'duplicate_key',
]

export const COMPARISON_CATEGORY_LABELS: Record<ComparisonCategory, string> = {
  only_in_source: 'Only in source',
  only_in_target: 'Only in target',
  identical: 'Identical',
  different: 'Different',
  duplicate_key: 'Duplicate key',
}

export const COMPARISON_STATUS_LABELS: Record<ComparisonStatus, string> = {
  pending: 'Pending',
  running: 'Running',
  succeeded: 'Finished',
  failed: 'Failed',
  canceled: 'Canceled',
}

export function isActiveComparisonStatus(status: ComparisonStatus): boolean {
  return status === 'pending' || status === 'running'
}

/** The refresh interval of an open comparison: every 2 s while it is pending or running, otherwise off. */
export function comparisonRefreshInterval(data: { comparison: { status: ComparisonStatus } } | undefined): number {
  return data && isActiveComparisonStatus(data.comparison.status) ? COMPARISON_ACTIVE_REFRESH_MS : 0
}

/** The comparison list's refresh interval: every 2 s while any comparison is pending or running. */
export function comparisonsRefreshInterval(
  data: { comparisons: readonly { status: ComparisonStatus }[] } | undefined,
): number {
  return data?.comparisons.some((c) => isActiveComparisonStatus(c.status)) ? COMPARISON_ACTIVE_REFRESH_MS : 0
}

export function matchKeyLabel(key: MatchKey): string {
  switch (key.kind) {
    case 'id_map':
      return 'ID map'
    case 'external_id':
      return `External ID ${key.field}`
    case 'composite':
      return `Composite key ${key.fields.join(' + ')}`
  }
}

// ---------------------------------------------------------------------------
// Match_Key choice (R15.4, R15.5)

/** Composite_Keys have one to three fields. */
export const MAX_COMPOSITE_FIELDS = 3

/**
 * What the Local_User picked for an object's Match_Key. `default` sends no
 * Match_Key, so the server uses the External_Id_Field of an upsert, otherwise
 * the ID_Map when it has entries, and refuses with `match_key_required` when
 * there is no default (R15.4, R15.5).
 */
export type MatchKeyChoice =
  | { kind: 'default' }
  | { kind: 'id_map' }
  | { kind: 'external_id'; field: string }
  | { kind: 'composite'; fields: string[] }

export const MATCH_KEY_KIND_LABELS: Record<MatchKeyChoice['kind'], string> = {
  default: 'Default',
  id_map: 'ID map',
  external_id: 'External ID field',
  composite: 'Composite key',
}

export const DEFAULT_MATCH_KEY_CHOICE: MatchKeyChoice = { kind: 'default' }

/** An empty choice of the given kind, used when the Local_User switches kinds. */
export function emptyMatchKeyChoice(kind: MatchKeyChoice['kind']): MatchKeyChoice {
  switch (kind) {
    case 'default':
      return { kind: 'default' }
    case 'id_map':
      return { kind: 'id_map' }
    case 'external_id':
      return { kind: 'external_id', field: '' }
    case 'composite':
      return { kind: 'composite', fields: [] }
  }
}

/**
 * Turns a choice into the request's Match_Key. Returns `undefined` for the
 * default, or an error message when the choice is incomplete.
 */
export function toMatchKey(choice: MatchKeyChoice): { ok: true; value: MatchKey | undefined } | { ok: false; message: string } {
  switch (choice.kind) {
    case 'default':
      return { ok: true, value: undefined }
    case 'id_map':
      return { ok: true, value: { kind: 'id_map' } }
    case 'external_id':
      return choice.field === ''
        ? { ok: false, message: 'Choose the External ID field to match records on.' }
        : { ok: true, value: { kind: 'external_id', field: choice.field } }
    case 'composite': {
      const fields = [...new Set(choice.fields.filter((f) => f !== ''))]
      if (fields.length < 1 || fields.length > MAX_COMPOSITE_FIELDS) {
        return { ok: false, message: `Choose one to ${MAX_COMPOSITE_FIELDS} fields for the composite key.` }
      }
      return { ok: true, value: { kind: 'composite', fields } }
    }
  }
}

/** What the Default option means for a plan object, shown next to the picker. */
export function defaultMatchKeyHint(operation: { kind: 'insert' } | { kind: 'upsert'; externalIdField: string } | null): string {
  if (operation?.kind === 'upsert') return `External ID ${operation.externalIdField}`
  return 'ID map, when earlier runs mapped these records'
}

// ---------------------------------------------------------------------------
// SOQL_Filter inputs

export type FilterValues = { condition: string; limit: string }

export const EMPTY_FILTER: FilterValues = { condition: '', limit: '' }

/** Parses the filter inputs. A blank condition or limit means none. */
export function toSoqlFilter(values: FilterValues): { ok: true; value: SoqlFilter } | { ok: false; message: string } {
  const condition = values.condition.trim()
  const rawLimit = values.limit.trim()
  let limit: number | null = null
  if (rawLimit !== '') {
    const parsed = Number(rawLimit)
    if (!Number.isInteger(parsed) || parsed < 1) return { ok: false, message: 'The limit must be a whole number of 1 or more.' }
    limit = parsed
  }
  return { ok: true, value: { condition: condition === '' ? null : condition, limit } }
}

// ---------------------------------------------------------------------------
// Start bodies (R15.1, R15.2, R15.3)

export type ObjectComparisonValues = {
  sourceEnvId: string
  targetEnvId: string
  object: string
  comparedFields: readonly string[]
  sourceFilter: FilterValues
  /** Off: the source filter is used in the target org too (R15.3). */
  separateTargetFilter: boolean
  targetFilter: FilterValues
  matchKey: MatchKeyChoice
}

export type ObjectComparisonErrors = Partial<
  Record<'sourceEnvId' | 'targetEnvId' | 'object' | 'comparedFields' | 'sourceFilter' | 'targetFilter' | 'matchKey', string>
>

export type StartComparisonBody =
  | { planId: string; objects?: { object: string; matchKey: MatchKey }[] }
  | {
      sourceEnvId: string
      targetEnvId: string
      object: {
        object: string
        comparedFields: string[]
        sourceFilter: SoqlFilter
        targetFilter: SoqlFilter | null
        matchKey?: MatchKey
      }
    }

/**
 * The body of `POST /api/data/comparisons` for one object between two
 * Environments, or the errors to show next to the controls.
 */
export function objectComparisonBody(
  values: ObjectComparisonValues,
): { ok: true; body: StartComparisonBody } | { ok: false; errors: ObjectComparisonErrors } {
  const errors: ObjectComparisonErrors = {}
  if (values.sourceEnvId === '') errors.sourceEnvId = 'Choose the source environment.'
  if (values.targetEnvId === '') errors.targetEnvId = 'Choose the target environment.'
  else if (values.targetEnvId === values.sourceEnvId) errors.targetEnvId = 'Choose two different environments.'
  if (values.object === '') errors.object = 'Choose the object to compare.'
  if (values.comparedFields.length === 0) errors.comparedFields = 'Choose at least one field to compare.'
  const sourceFilter = toSoqlFilter(values.sourceFilter)
  if (!sourceFilter.ok) errors.sourceFilter = sourceFilter.message
  const targetFilter = values.separateTargetFilter ? toSoqlFilter(values.targetFilter) : null
  if (targetFilter && !targetFilter.ok) errors.targetFilter = targetFilter.message
  const matchKey = toMatchKey(values.matchKey)
  if (!matchKey.ok) errors.matchKey = matchKey.message
  if (Object.keys(errors).length > 0 || !sourceFilter.ok || !matchKey.ok || (targetFilter && !targetFilter.ok)) {
    return { ok: false, errors }
  }
  return {
    ok: true,
    body: {
      sourceEnvId: values.sourceEnvId,
      targetEnvId: values.targetEnvId,
      object: {
        object: values.object,
        comparedFields: [...values.comparedFields],
        sourceFilter: sourceFilter.value,
        targetFilter: targetFilter?.ok ? targetFilter.value : null,
        ...(matchKey.value ? { matchKey: matchKey.value } : {}),
      },
    },
  }
}

/**
 * The body for a comparison of every Plan_Object (R15.1). Only objects whose
 * Match_Key is not the default are listed; the rest use the plan's defaults.
 */
export function planComparisonBody(
  planId: string,
  choices: Readonly<Record<string, MatchKeyChoice>>,
): { ok: true; body: StartComparisonBody } | { ok: false; errors: Record<string, string> } {
  const errors: Record<string, string> = {}
  const objects: { object: string; matchKey: MatchKey }[] = []
  for (const [object, choice] of Object.entries(choices)) {
    const key = toMatchKey(choice)
    if (!key.ok) errors[object] = key.message
    else if (key.value) objects.push({ object, matchKey: key.value })
  }
  if (Object.keys(errors).length > 0) return { ok: false, errors }
  return { ok: true, body: objects.length > 0 ? { planId, objects } : { planId } }
}

/** Fields that can be compared or used as a Match_Key: in both orgs with compatible types, without `Id` (R15.6). */
export function comparableFieldNames(fields: readonly { name: string; status: string }[]): string[] {
  return fields
    .filter((f) => (f.status === 'selectable' || f.status === 'not_createable') && f.name !== 'Id')
    .map((f) => f.name)
}

// ---------------------------------------------------------------------------
// Copy missing records (R16.1, R13.2)

/** A production target needs its label typed exactly, with the same case (R13.2). */
export function typedLabelMatches(typed: string, label: string | null): boolean {
  return label !== null && typed === label
}
