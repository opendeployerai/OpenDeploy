/**
 * Browser-safe helpers for the plan editor of the Data_Migration_Screen
 * (task 14.2). Pure functions over the plan draft and the views the
 * `/api/data/describe` and `/api/data/plans/[id]/load-order` routes return.
 * Only types are imported from server modules.
 */

import { SALESFORCE_ID_PATTERN } from '../orgs/validate'
import type { FieldSelectionEntry, FieldStatus, SObjectSummary } from './describe'
import { checkSoqlFilter, MAX_LIMIT, MIN_LIMIT } from './filter'
import type { Edge } from './graph'
import { MASKABLE_TYPES } from './plan'
import type { FieldSelectionView, LoadOrderView } from './service'
import type { LookupRule, MaskingRule, MigrationPlan, PlanInput, PlanObject, RunOptions, SoqlFilter } from './types'

export type { FieldSelectionEntry, FieldSelectionView, LoadOrderView, SObjectSummary }

// ---------------------------------------------------------------------------
// Endpoints

export const DATA_OBJECTS_ENDPOINT = '/api/data/objects'
export const DATA_DESCRIBE_ENDPOINT = '/api/data/describe'
export const DATA_FILTER_CHECK_ENDPOINT = '/api/data/filter-check'

/** The objects offered for a saved plan's Environments (R2.1). */
export function offeredObjectsEndpoint(planId: string): string {
  return `${DATA_OBJECTS_ENDPOINT}?${new URLSearchParams({ planId }).toString()}`
}

/** One object's field selection in both orgs (R2.3). */
export function describeEndpoint(sourceEnvId: string, targetEnvId: string, object: string): string {
  return `${DATA_DESCRIBE_ENDPOINT}?${new URLSearchParams({ source: sourceEnvId, target: targetEnvId, object }).toString()}`
}

export function loadOrderEndpoint(planId: string): string {
  return `/api/data/plans/${encodeURIComponent(planId)}/load-order`
}

// ---------------------------------------------------------------------------
// Field statuses (R2.4 to R2.6)

export const FIELD_STATUS_LABELS: Record<FieldStatus, string> = {
  selectable: 'Selectable',
  not_createable: 'Not createable',
  incompatible: 'Incompatible',
  source_only: 'Source only',
  target_only: 'Target only',
}

export function fieldStatusTone(status: FieldStatus): 'neutral' | 'warning' | 'destructive' {
  switch (status) {
    case 'selectable':
      return 'neutral'
    case 'incompatible':
      return 'destructive'
    default:
      return 'warning'
  }
}

/** The rows of a field table: every field but `Id`, which is always exported and never selected. */
export function fieldRows(view: FieldSelectionView): FieldSelectionEntry[] {
  return view.fields.filter((entry) => entry.name !== 'Id')
}

/** Field rows whose name contains the search text, ignoring case. */
export function filterFieldRows(rows: readonly FieldSelectionEntry[], search: string): FieldSelectionEntry[] {
  const needle = search.trim().toLowerCase()
  if (needle === '') return [...rows]
  return rows.filter((row) => row.name.toLowerCase().includes(needle))
}

// ---------------------------------------------------------------------------
// Plan_Objects

/** The objects that can still be added: offered and not already in the plan (R2.1). */
export function addableObjects(offered: readonly SObjectSummary[], planObjects: readonly PlanObject[]): SObjectSummary[] {
  const taken = new Set(planObjects.map((o) => o.object))
  return offered.filter((o) => !taken.has(o.name))
}

/**
 * A new Plan_Object from its describe: the preselected fields (R2.4), insert,
 * no filter, the default Lookup_Rule of each preselected lookup (R4.2 to R4.4),
 * and no Masking_Rules. Suggested masks are offered, not applied (R5.8).
 */
export function newPlanObject(view: FieldSelectionView): PlanObject {
  const lookupRules: Record<string, LookupRule> = {}
  for (const field of view.preselected) {
    const rule = view.defaultLookupRules[field]
    if (rule) lookupRules[field] = rule
  }
  return {
    object: view.object,
    fields: [...view.preselected],
    filter: { condition: null, limit: null },
    operation: { kind: 'insert' },
    lookupRules,
    maskingRules: {},
  }
}

function withoutKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  const next = { ...record }
  delete next[key]
  return next
}

/**
 * Selects or clears one field. Clearing drops the field's Lookup_Rule and
 * Masking_Rule, which the server refuses on unselected fields. Selecting a
 * lookup adds its default Lookup_Rule when it has one (R4.2 to R4.4).
 */
export function setFieldSelected(
  planObject: PlanObject,
  field: string,
  selected: boolean,
  view: FieldSelectionView | null,
): PlanObject {
  const has = planObject.fields.includes(field)
  if (selected === has) return planObject
  if (!selected) {
    return {
      ...planObject,
      fields: planObject.fields.filter((f) => f !== field),
      lookupRules: withoutKey(planObject.lookupRules, field),
      maskingRules: withoutKey(planObject.maskingRules, field),
    }
  }
  const rule = view?.defaultLookupRules[field] ?? null
  return {
    ...planObject,
    fields: [...planObject.fields, field],
    lookupRules: rule && !planObject.lookupRules[field] ? { ...planObject.lookupRules, [field]: rule } : planObject.lookupRules,
  }
}

/** Selects every selectable field, or clears every field. */
export function setAllFieldsSelected(planObject: PlanObject, selected: boolean, view: FieldSelectionView): PlanObject {
  if (!selected) return { ...planObject, fields: [], lookupRules: {}, maskingRules: {} }
  let next = planObject
  for (const row of fieldRows(view)) {
    if (row.status === 'selectable') next = setFieldSelected(next, row.name, true, view)
  }
  return next
}

export function setLookupRule(planObject: PlanObject, field: string, rule: LookupRule): PlanObject {
  return { ...planObject, lookupRules: { ...planObject.lookupRules, [field]: rule } }
}

export function setMaskingRule(planObject: PlanObject, field: string, rule: MaskingRule | null): PlanObject {
  return {
    ...planObject,
    maskingRules: rule ? { ...planObject.maskingRules, [field]: rule } : withoutKey(planObject.maskingRules, field),
  }
}

// ---------------------------------------------------------------------------
// Lookups (R3.1, R4.1)

function entryOf(view: FieldSelectionView | null, field: string): FieldSelectionEntry | null {
  return view?.fields.find((entry) => entry.name === field) ?? null
}

export type LookupRow = {
  field: string
  referenceTo: string[]
  /** Whether "leave blank" is allowed: the field is nillable in the target org (R4.4). */
  nillable: boolean
  rule: LookupRule | null
  defaultRule: LookupRule | null
}

/**
 * The selected External_Lookups of a Plan_Object: reference fields none of
 * whose referenced objects is a Plan_Object (R3.1). Each needs a Lookup_Rule (R4.1).
 */
export function externalLookupRows(
  planObject: PlanObject,
  view: FieldSelectionView | null,
  planObjectNames: readonly string[],
): LookupRow[] {
  const inPlan = new Set(planObjectNames)
  const rows: LookupRow[] = []
  for (const field of planObject.fields) {
    const entry = entryOf(view, field)
    const source = entry?.source
    if (!source || source.type !== 'reference') continue
    if (source.referenceTo.some((name) => inPlan.has(name))) continue
    rows.push({
      field,
      referenceTo: source.referenceTo,
      nillable: (entry.target ?? source).nillable,
      rule: planObject.lookupRules[field] ?? null,
      defaultRule: view?.defaultLookupRules[field] ?? null,
    })
  }
  return rows
}

/** The selected In_Plan_Lookups of a Plan_Object, as `field → referenced Plan_Objects` (R3.1). */
export function inPlanLookupFields(
  planObject: PlanObject,
  view: FieldSelectionView | null,
  planObjectNames: readonly string[],
): { field: string; to: string[] }[] {
  const inPlan = new Set(planObjectNames)
  const rows: { field: string; to: string[] }[] = []
  for (const field of planObject.fields) {
    const source = entryOf(view, field)?.source
    if (!source || source.type !== 'reference') continue
    const to = source.referenceTo.filter((name) => inPlan.has(name))
    if (to.length > 0) rows.push({ field, to })
  }
  return rows
}

export function sameRule(a: LookupRule | MaskingRule | null, b: LookupRule | MaskingRule | null): boolean {
  if (a === null || b === null) return a === b
  return JSON.stringify(a) === JSON.stringify(b)
}

export const LOOKUP_KIND_LABELS: Record<LookupRule['kind'], string> = {
  match: 'Match by field',
  fixed: 'Fixed record id',
  blank: 'Leave blank',
}

/** A starting rule when the Local_User switches a Lookup_Rule to another kind. */
export function lookupRuleOfKind(kind: LookupRule['kind'], previous: LookupRule | null, nillable: boolean): LookupRule {
  if (previous?.kind === kind) return previous
  switch (kind) {
    case 'match':
      return { kind: 'match', matchField: '', fallback: nillable ? 'blank' : 'fail' }
    case 'fixed':
      return { kind: 'fixed', targetId: '' }
    case 'blank':
      return { kind: 'blank' }
  }
}

/** A problem with a Lookup_Rule the server would refuse, or null (R4.1, R4.7). */
export function lookupRuleProblem(row: LookupRow): string | null {
  const rule = row.rule
  if (rule === null) {
    return row.defaultRule ? null : 'Choose how to fill this field. It is required in the target org.'
  }
  if (rule.kind === 'match' && rule.matchField.trim() === '') return 'Enter the field to match on.'
  if (rule.kind === 'fixed' && !SALESFORCE_ID_PATTERN.test(rule.targetId.trim())) {
    return 'Enter a 15 or 18 character Salesforce record id.'
  }
  if (rule.kind === 'blank' && !row.nillable) return 'This field is required in the target org, so it cannot be left blank.'
  return null
}

// ---------------------------------------------------------------------------
// Masking (R5.1, R5.6, R5.8)

export const MASK_KIND_LABELS: Record<MaskingRule['kind'], string> = {
  fixed: 'Fixed value',
  scramble: 'Scramble',
  masked_email: 'Masked email',
  blank: 'Set blank',
}

export type MaskRow = {
  field: string
  type: string
  /** Whether "set blank" is allowed (R5.6). */
  nillable: boolean
  rule: MaskingRule | null
  suggested: MaskingRule | null
}

/** The selected fields that may have a Masking_Rule: string, textarea, email, phone, and URL (R5.1). */
export function maskRows(planObject: PlanObject, view: FieldSelectionView | null): MaskRow[] {
  const rows: MaskRow[] = []
  for (const field of planObject.fields) {
    const entry = entryOf(view, field)
    const source = entry?.source
    const rule = planObject.maskingRules[field] ?? null
    if (!source) {
      // Unknown until the describe arrives; still show an existing rule so it is not lost from view.
      if (rule) rows.push({ field, type: 'unknown', nillable: true, rule, suggested: null })
      continue
    }
    if (!MASKABLE_TYPES.includes(source.type)) continue
    rows.push({
      field,
      type: source.type,
      nillable: (entry.target ?? source).nillable,
      rule,
      suggested: view?.suggestedMasks[field] ?? null,
    })
  }
  return rows
}

/** Suggested Masking_Rules for selected fields that have no rule yet (R5.8). */
export function pendingSuggestions(rows: readonly MaskRow[]): Record<string, MaskingRule> {
  const pending: Record<string, MaskingRule> = {}
  for (const row of rows) if (row.suggested && row.rule === null) pending[row.field] = row.suggested
  return pending
}

export function applySuggestions(planObject: PlanObject, suggestions: Record<string, MaskingRule>): PlanObject {
  return { ...planObject, maskingRules: { ...planObject.maskingRules, ...suggestions } }
}

export function maskRuleOfKind(kind: MaskingRule['kind'], previous: MaskingRule | null): MaskingRule {
  if (previous?.kind === kind) return previous
  return kind === 'fixed' ? { kind: 'fixed', value: '' } : { kind }
}

export function describeMask(rule: MaskingRule): string {
  return rule.kind === 'fixed' ? `${MASK_KIND_LABELS.fixed}: "${rule.value}"` : MASK_KIND_LABELS[rule.kind]
}

// ---------------------------------------------------------------------------
// SOQL_Filter (R2.7, R2.8)

export type FilterInput = { condition: string; limit: string }

export function filterInputOf(filter: SoqlFilter): FilterInput {
  return { condition: filter.condition ?? '', limit: filter.limit === null ? '' : String(filter.limit) }
}

/** Reads the filter box with the same rules as the server's guard (R2.7, R2.8). */
export function parseFilterInput(input: FilterInput): { ok: true; filter: SoqlFilter } | { ok: false; reason: string } {
  const condition = input.condition.trim()
  const check = checkSoqlFilter(condition)
  if (!check.ok) return { ok: false, reason: check.reason }
  const limitText = input.limit.trim()
  let limit: number | null = null
  if (limitText !== '') {
    const n = Number(limitText)
    if (!/^\d+$/.test(limitText) || !Number.isSafeInteger(n) || n < MIN_LIMIT || n > MAX_LIMIT) {
      return { ok: false, reason: `The record limit must be a whole number from 1 to ${MAX_LIMIT.toLocaleString('en-US')}.` }
    }
    limit = n
  }
  return { ok: true, filter: { condition: condition === '' ? null : condition, limit } }
}

// ---------------------------------------------------------------------------
// Saving

/**
 * The body of `PUT /api/data/plans/[id]`: the saved basics with the edited
 * objects and run options (the saved options when none are given).
 */
export function planObjectsBody(plan: MigrationPlan, objects: readonly PlanObject[], options: RunOptions = plan.options): PlanInput {
  return {
    name: plan.name,
    sourceEnvId: plan.sourceEnvId,
    targetEnvId: plan.targetEnvId,
    objects: [...objects],
    options: { ...options },
  }
}

export function objectsEqual(a: readonly PlanObject[], b: readonly PlanObject[]): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

export function optionsEqual(a: RunOptions, b: RunOptions): boolean {
  return a.skipMigrated === b.skipMigrated
}

/** Problems the server would refuse, found before saving, by object. Empty when the draft can be sent. */
export function draftProblems(
  objects: readonly PlanObject[],
  views: Readonly<Record<string, FieldSelectionView | undefined>>,
): { object: string; field: string | null; message: string }[] {
  const names = objects.map((o) => o.object)
  const problems: { object: string; field: string | null; message: string }[] = []
  for (const planObject of objects) {
    const view = views[planObject.object] ?? null
    if (planObject.operation.kind === 'upsert' && planObject.operation.externalIdField === '') {
      problems.push({ object: planObject.object, field: null, message: 'Choose the External ID field to upsert on.' })
    }
    for (const row of externalLookupRows(planObject, view, names)) {
      const problem = lookupRuleProblem(row)
      if (problem) problems.push({ object: planObject.object, field: row.field, message: problem })
    }
    for (const row of maskRows(planObject, view)) {
      if (row.rule?.kind === 'blank' && !row.nillable) {
        problems.push({
          object: planObject.object,
          field: row.field,
          message: 'This field is required in the target org, so it cannot be set blank.',
        })
      }
    }
  }
  return problems
}

// ---------------------------------------------------------------------------
// Load_Order panel (R3.5)

export type LoadOrderRow = {
  position: number
  object: string
  /** Plan_Objects this object loads after, through non-deferred In_Plan_Lookups. */
  after: { field: string; to: string }[]
  /** Deferred_Lookups of this object, set by a second-pass update. */
  deferred: { field: string; to: string }[]
}

function edgeKey(edge: Edge): string {
  return `${edge.from}\u0000${edge.field}\u0000${edge.to}`
}

export function loadOrderRows(view: LoadOrderView): LoadOrderRow[] {
  const deferredKeys = new Set(view.deferred.map(edgeKey))
  return view.order.map((object, index) => ({
    position: index + 1,
    object,
    after: view.inPlanLookups
      .filter((edge) => edge.from === object && !deferredKeys.has(edgeKey(edge)))
      .map(({ field, to }) => ({ field, to })),
    deferred: view.deferred.filter((edge) => edge.from === object).map(({ field, to }) => ({ field, to })),
  }))
}
