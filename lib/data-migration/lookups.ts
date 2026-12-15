/**
 * Lookup_Rules for External_Lookups (R4, design: "Transform pipeline").
 *
 * - `defaultLookupRule` picks the rule a new External_Lookup starts with:
 *   `RecordTypeId` matches on `DeveloperName` (R4.2), lookups to `User` use the
 *   target org's running user (R4.3), and every other nillable lookup is left
 *   blank (R4.4). A lookup with no default returns `null`, so the Local_User
 *   has to choose a rule before the plan can run (R4.1).
 * - `matchQuerySpec` says which records the gateway queries in both orgs for
 *   a match-by-field rule (R4.5).
 * - `buildMatchMap` turns the queried rows into a source id to target id map,
 *   records why unresolved source ids failed, and counts the affected rows
 *   (R4.5, R4.6).
 * - `resolveExternal` gives the value one row loads for an External_Lookup.
 * - `checkFixedId` rejects a fixed id that is not a 15 or 18 character id of
 *   a record of the referenced object in the target org (R4.7).
 *
 * Everything here is pure. The gateway runs the queries and passes the rows in.
 */

import { SALESFORCE_ID_PATTERN } from '../orgs/validate'
import type { FieldInfo } from './describe'
import type { DataResult, LookupRule } from './types'

export type MatchRule = Extract<LookupRule, { kind: 'match' }>

/* ----------------------------------------------------------- defaults */

export const RECORD_TYPE_FIELD = 'RecordTypeId'
export const RECORD_TYPE_MATCH_FIELD = 'DeveloperName'

/**
 * The default Lookup_Rule of an External_Lookup.
 *
 * @param source the field in the source org's Field_Describe.
 * @param target the same field in the target org, or null when unknown. Its
 *   `nillable` flag decides whether "leave blank" is allowed (R4.4) and which
 *   fallback the `RecordTypeId` match uses.
 * @param runningUserId the id of the user the target Environment is
 *   authorized as, or null when it is not known yet.
 * @returns the rule, or null when the field has no default (a non-nillable
 *   lookup that is neither `RecordTypeId` nor a `User` lookup with a known
 *   running user).
 */
export function defaultLookupRule(
  source: FieldInfo,
  target: FieldInfo | null,
  runningUserId: string | null,
): LookupRule | null {
  const nillable = (target ?? source).nillable
  if (source.name === RECORD_TYPE_FIELD && source.referenceTo.includes('RecordType')) {
    return { kind: 'match', matchField: RECORD_TYPE_MATCH_FIELD, fallback: nillable ? 'blank' : 'fail' }
  }
  if (source.referenceTo.includes('User') && runningUserId && SALESFORCE_ID_PATTERN.test(runningUserId)) {
    return { kind: 'fixed', targetId: runningUserId }
  }
  return nillable ? { kind: 'blank' } : null
}

/* ------------------------------------------------------- match queries */

export type MatchQuerySpec = {
  /** The referenced objects to query in both orgs, in `referenceTo` order. */
  objects: string[]
  /** The field whose values must be equal in both orgs. */
  matchField: string
  /**
   * For `RecordTypeId`: only record types of this object are queried
   * (`WHERE SobjectType = '<object>'`, R4.2). Null for every other field.
   */
  sobjectType: string | null
}

/**
 * What the gateway queries in both orgs for a match-by-field rule on
 * `object.field`: `SELECT Id, <matchField> FROM <each object>` (R4.5).
 */
export function matchQuerySpec(object: string, field: FieldInfo, rule: MatchRule): MatchQuerySpec {
  const isRecordType = field.name === RECORD_TYPE_FIELD && field.referenceTo.includes('RecordType')
  return {
    objects: isRecordType ? ['RecordType'] : [...field.referenceTo],
    matchField: rule.matchField,
    sobjectType: isRecordType ? object : null,
  }
}

/* ----------------------------------------------------------- match map */

/** One queried record of a referenced object. */
export type MatchRecord = {
  id: string
  /** The match field value; null or blank never matches. */
  value: string | null
  /**
   * The referenced object the record belongs to, for polymorphic lookups.
   * When set on both sides, a source record only matches target records of
   * the same object.
   */
  object?: string
}

export type UnresolvedReason =
  /** The referenced record was not among the queried source records. */
  | 'not_in_source'
  /** The source record's match value is blank. */
  | 'blank_value'
  /** No target record has an equal match value. */
  | 'no_match'
  /** More than one target record has an equal match value. */
  | 'ambiguous'

export type MatchCounts = {
  /** Referencing rows whose source id maps to a target id. */
  mapped: number
  /** Referencing rows whose source id is unresolved, by reason. */
  noMatch: number
  ambiguous: number
  notInSource: number
  blankValue: number
  /** Unresolved rows left blank by a `blank` fallback (R4.6). */
  blanked: number
  /** Unresolved rows failed by a `fail` fallback (R4.6). */
  failed: number
}

export type MatchMap = {
  rule: MatchRule
  /** Source id to target id, for source ids with exactly one target match. */
  map: Map<string, string>
  /** Why each queried source id that did not map failed. */
  unresolved: Map<string, UnresolvedReason>
  /** Counts over the referencing values passed to `buildMatchMap`. */
  counts: MatchCounts
}

const AMBIGUOUS: unique symbol = Symbol('ambiguous')

function isBlank(value: string | null | undefined): boolean {
  return value === null || value === undefined || value.trim() === ''
}

function matchKey(record: MatchRecord): string {
  return `${record.object ?? ''}\u0000${record.value}`
}

/**
 * Builds the source id to target id map of a match-by-field rule (R4.5).
 * A source id maps when exactly one target record has an equal match value
 * (exact string comparison). Zero or several matches leave it unresolved, and
 * the rule's fallback applies to every row that references it (R4.6).
 *
 * @param referenced the External_Lookup value of each exported row (one
 *   entry per row, repeats allowed). Blank values are not lookups and are not
 *   counted. A non-blank value missing from `sourceRecords` is unresolved
 *   with reason `not_in_source`.
 */
export function buildMatchMap(
  rule: MatchRule,
  sourceRecords: Iterable<MatchRecord>,
  targetRecords: Iterable<MatchRecord>,
  referenced: Iterable<string | null> = [],
): MatchMap {
  // Target ids by match key; a second id for the same key makes it ambiguous.
  const targets = new Map<string, string | typeof AMBIGUOUS>()
  for (const t of targetRecords) {
    if (isBlank(t.value)) continue
    const key = matchKey(t)
    const existing = targets.get(key)
    if (existing === undefined) targets.set(key, t.id)
    else if (existing !== t.id) targets.set(key, AMBIGUOUS)
  }

  const map = new Map<string, string>()
  const unresolved = new Map<string, UnresolvedReason>()
  for (const s of sourceRecords) {
    if (map.has(s.id) || unresolved.has(s.id)) continue
    if (isBlank(s.value)) {
      unresolved.set(s.id, 'blank_value')
      continue
    }
    const hit = targets.get(matchKey(s))
    if (hit === undefined) unresolved.set(s.id, 'no_match')
    else if (hit === AMBIGUOUS) unresolved.set(s.id, 'ambiguous')
    else map.set(s.id, hit)
  }

  const counts: MatchCounts = {
    mapped: 0,
    noMatch: 0,
    ambiguous: 0,
    notInSource: 0,
    blankValue: 0,
    blanked: 0,
    failed: 0,
  }
  for (const value of referenced) {
    if (value === null || isBlank(value)) continue
    if (map.has(value)) {
      counts.mapped++
      continue
    }
    const reason = unresolved.get(value) ?? 'not_in_source'
    if (reason === 'no_match') counts.noMatch++
    else if (reason === 'ambiguous') counts.ambiguous++
    else if (reason === 'not_in_source') counts.notInSource++
    else counts.blankValue++
    if (rule.fallback === 'blank') counts.blanked++
    else counts.failed++
  }

  return { rule, map, unresolved, counts }
}

/* ----------------------------------------------------- per-row resolve */

export type ExternalResolution = { ok: true; value: string } | { ok: false; reason: string }

const REASON_TEXT: Record<UnresolvedReason, string> = {
  not_in_source: 'the referenced source record was not found',
  blank_value: 'the referenced source record has a blank match value',
  no_match: 'no target record has an equal match value',
  ambiguous: 'more than one target record has an equal match value',
}

/**
 * The value one row loads for an External_Lookup. A blank source value stays
 * blank under every rule. `fixed` gives its id, `blank` gives an empty value,
 * and `match` gives the mapped target id or applies the fallback (R4.5, R4.6).
 * The failure reason names the field and source id, never the match value.
 *
 * @param matchMap required for `match` rules; a missing map fails the row.
 */
export function resolveExternal(
  field: string,
  rule: LookupRule,
  sourceValue: string | null,
  matchMap: MatchMap | null = null,
): ExternalResolution {
  if (sourceValue === null || isBlank(sourceValue)) return { ok: true, value: '' }
  switch (rule.kind) {
    case 'blank':
      return { ok: true, value: '' }
    case 'fixed':
      return { ok: true, value: rule.targetId }
    case 'match': {
      const hit = matchMap?.map.get(sourceValue)
      if (hit !== undefined) return { ok: true, value: hit }
      if (rule.fallback === 'blank') return { ok: true, value: '' }
      const why = matchMap ? REASON_TEXT[matchMap.unresolved.get(sourceValue) ?? 'not_in_source'] : 'no match data was loaded'
      return {
        ok: false,
        reason: `${field}: the lookup to ${sourceValue} could not be matched by ${rule.matchField} (${why}).`,
      }
    }
  }
}

/* ---------------------------------------------------------- fixed ids */

/** The first 15 characters identify a record; the 18-character suffix is a case checksum. */
function id15(id: string): string {
  return id.slice(0, 15)
}

/**
 * Checks a fixed-id Lookup_Rule (R4.7).
 *
 * @param referenceTo the objects the lookup field may reference.
 * @param found the result of looking the id up in the target org: the record
 *   id and its object, or null when no record has that id. Pass `undefined`
 *   to check only the id format (before the target org has been queried).
 */
export function checkFixedId(
  targetId: string,
  referenceTo: readonly string[],
  found?: { id: string; object: string } | null,
): DataResult<string> {
  if (!SALESFORCE_ID_PATTERN.test(targetId)) {
    return fixedIdError('id_format', 'The fixed id must be a 15 or 18 character Salesforce record id.')
  }
  if (found === undefined) return { ok: true, value: targetId }
  if (found === null || id15(found.id) !== id15(targetId)) {
    return fixedIdError('not_found', `No record with id ${targetId} exists in the target org.`)
  }
  if (!referenceTo.includes(found.object)) {
    const expected = referenceTo.length === 0 ? 'no object' : referenceTo.join(', ')
    return fixedIdError(
      'wrong_object',
      `The record ${targetId} is a ${found.object} record, but the lookup references ${expected}.`,
    )
  }
  return { ok: true, value: targetId }
}

function fixedIdError(rule: string, message: string): DataResult<string> {
  return { ok: false, error: { code: 'invalid_lookup_rule', message, rule } }
}
