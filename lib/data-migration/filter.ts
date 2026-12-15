/**
 * SOQL_Filter guard and query building for the Data_Migrator.
 *
 * `checkSoqlFilter` scans a `WHERE` condition once with a small tokenizer and
 * refuses anything that could break out of the `WHERE` clause (R2.8).
 * `buildExportQuery` and `buildCountQuery` only put a condition into a query
 * after it passes that check (R13.11), and only accept object and field names
 * that appear in the describe of the org the query runs against (R13.10).
 *
 * Salesforce still validates field names and the condition itself when the
 * `COUNT()` check runs (R2.9).
 */

import type { DataResult, SoqlFilter } from './types'

/** Longest condition accepted (R2.7). */
export const MAX_CONDITION_LENGTH = 4000
/** Record limit bounds (R2.7). */
export const MIN_LIMIT = 1
export const MAX_LIMIT = 10_000_000

/** Words refused outside quoted strings, whole word and case-insensitive (R2.8). */
export const FORBIDDEN_WORDS: readonly string[] = [
  'SELECT',
  'FROM',
  'GROUP',
  'HAVING',
  'ORDER',
  'LIMIT',
  'OFFSET',
  'FOR',
  'WITH',
  'UPDATE',
  'TYPEOF',
]

const FORBIDDEN = new Set(FORBIDDEN_WORDS)

/**
 * The part of an object's Field_Describe this module needs. Structurally
 * compatible with the richer describe type, which has more properties.
 */
export type DescribedObject = {
  name: string
  fields: ReadonlyArray<{ name: string }>
}

export type FilterCheck = { ok: true } | { ok: false; reason: string }

function isWordChar(ch: string): boolean {
  return /[A-Za-z0-9_]/.test(ch)
}

/**
 * Checks a SOQL_Filter condition (R2.8). Quoted strings, with `\'` and `\\`
 * escapes, are skipped as one token. Outside strings, `;`, the forbidden words,
 * and unbalanced parentheses are refused. An empty condition is accepted and
 * means "no condition".
 */
export function checkSoqlFilter(cond: string): FilterCheck {
  if (typeof cond !== 'string') return { ok: false, reason: 'The filter condition must be text.' }
  if (cond.length > MAX_CONDITION_LENGTH) {
    return {
      ok: false,
      reason: `The filter condition is ${cond.length} characters long. The most allowed is ${MAX_CONDITION_LENGTH}.`,
    }
  }

  let depth = 0
  let i = 0
  const n = cond.length
  while (i < n) {
    const ch = cond[i]

    if (ch === "'") {
      // Skip a quoted string as one token.
      i++
      let closed = false
      while (i < n) {
        const c = cond[i]
        if (c === '\\') {
          if (i + 1 >= n) break
          i += 2
          continue
        }
        if (c === "'") {
          closed = true
          i++
          break
        }
        i++
      }
      if (!closed) return { ok: false, reason: 'The filter condition has a quoted string that is not closed.' }
      continue
    }

    if (ch === ';') {
      return { ok: false, reason: 'The filter condition cannot contain ";" outside a quoted string.' }
    }

    if (ch === '(') {
      depth++
      i++
      continue
    }
    if (ch === ')') {
      depth--
      if (depth < 0) {
        return { ok: false, reason: 'The filter condition has a ")" without a matching "(".' }
      }
      i++
      continue
    }

    if (isWordChar(ch)) {
      const start = i
      while (i < n && isWordChar(cond[i])) i++
      const word = cond.slice(start, i).toUpperCase()
      if (FORBIDDEN.has(word)) {
        return {
          ok: false,
          reason:
            `The filter condition cannot use "${word}" outside a quoted string. ` +
            'Enter only a WHERE condition: subqueries and the keywords FROM, GROUP BY, HAVING, ORDER BY, ' +
            'LIMIT, OFFSET, FOR UPDATE, WITH, and TYPEOF are not allowed. Use the record limit box for a limit.',
        }
      }
      continue
    }

    i++
  }

  if (depth !== 0) {
    return { ok: false, reason: 'The filter condition has a "(" without a matching ")".' }
  }
  return { ok: true }
}

/** Checks the record limit of a SOQL_Filter (R2.7). `null` means no limit. */
export function checkLimit(limit: number | null): FilterCheck {
  if (limit === null) return { ok: true }
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < MIN_LIMIT || limit > MAX_LIMIT) {
    return {
      ok: false,
      reason: `The record limit must be a whole number from ${MIN_LIMIT} to ${MAX_LIMIT.toLocaleString('en-US')}.`,
    }
  }
  return { ok: true }
}

/** Checks both parts of a SOQL_Filter (R2.7, R2.8). */
export function checkFilter(filter: SoqlFilter): FilterCheck {
  if (filter.condition !== null) {
    const c = checkSoqlFilter(filter.condition)
    if (!c.ok) return c
  }
  return checkLimit(filter.limit)
}

/**
 * Returns the describe's spelling of `name` when it is a field of `describe`,
 * otherwise `null`. API names are compared case-insensitively, as Salesforce does.
 */
function describedField(name: string, describe: DescribedObject): string | null {
  if (typeof name !== 'string' || name.length === 0) return null
  const lower = name.toLowerCase()
  for (const f of describe.fields) {
    if (f.name.toLowerCase() === lower) return f.name
  }
  return null
}

/** True when `name` is a field API name in `describe` (R13.10). */
export function isDescribedName(name: string, describe: DescribedObject): boolean {
  return describedField(name, describe) !== null
}

function normalizedCondition(cond: string | null): string | null {
  if (cond === null) return null
  return cond.trim() === '' ? null : cond
}

function resolveObject(object: string, describe: DescribedObject): DataResult<string> {
  if (typeof object !== 'string' || object.length === 0 || object.toLowerCase() !== describe.name.toLowerCase()) {
    return {
      ok: false,
      error: { code: 'unknown_object', message: `The object "${object}" is not in the org's describe.`, object },
    }
  }
  return { ok: true, value: describe.name }
}

function whereClause(filter: SoqlFilter, object: string): DataResult<string> {
  const cond = normalizedCondition(filter.condition)
  if (cond === null) return { ok: true, value: '' }
  const check = checkSoqlFilter(cond)
  if (!check.ok) {
    return { ok: false, error: { code: 'invalid_filter', message: check.reason, object } }
  }
  return { ok: true, value: ` WHERE (${cond})` }
}

/**
 * Builds the export query of a Plan_Object (R7.1):
 * `SELECT Id, <fields> FROM <Object>` plus ` WHERE (<cond>)` and ` LIMIT <n>`.
 * Refuses an object or field that is not in `describe` (R13.10) and a filter
 * that fails the guard (R13.11). `Id` and repeated fields are listed once.
 */
export function buildExportQuery(
  object: string,
  fields: readonly string[],
  filter: SoqlFilter,
  describe: DescribedObject,
): DataResult<string> {
  const obj = resolveObject(object, describe)
  if (!obj.ok) return obj

  const selected: string[] = []
  const seen = new Set<string>(['id'])
  for (const name of fields) {
    const resolved = describedField(name, describe)
    if (resolved === null) {
      return {
        ok: false,
        error: {
          code: 'unknown_field',
          message: `The field "${name}" is not in the describe of ${obj.value}.`,
          object: obj.value,
          field: name,
        },
      }
    }
    const key = resolved.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    selected.push(resolved)
  }

  const where = whereClause(filter, obj.value)
  if (!where.ok) return where

  const limit = checkLimit(filter.limit)
  if (!limit.ok) {
    return { ok: false, error: { code: 'invalid_filter', message: limit.reason, object: obj.value } }
  }

  const list = ['Id', ...selected].join(', ')
  const limitClause = filter.limit === null ? '' : ` LIMIT ${filter.limit}`
  return { ok: true, value: `SELECT ${list} FROM ${obj.value}${where.value}${limitClause}` }
}

/**
 * Builds the `SELECT COUNT()` query used to check a SOQL_Filter (R2.9):
 * `SELECT COUNT() FROM <Object>` plus ` WHERE (<cond>)`.
 * Refuses an object not in `describe` (R13.10) and a filter that fails the guard (R13.11).
 */
export function buildCountQuery(object: string, filter: SoqlFilter, describe: DescribedObject): DataResult<string> {
  const obj = resolveObject(object, describe)
  if (!obj.ok) return obj

  const where = whereClause(filter, obj.value)
  if (!where.ok) return where

  const limit = checkLimit(filter.limit)
  if (!limit.ok) {
    return { ok: false, error: { code: 'invalid_filter', message: limit.reason, object: obj.value } }
  }

  return { ok: true, value: `SELECT COUNT() FROM ${obj.value}${where.value}` }
}
