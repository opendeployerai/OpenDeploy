/**
 * Row_Fingerprints for pairing Bulk API 2.0 result rows with the source rows
 * of a Load_Job (Requirements 8.6, 8.10; design "Pairing", key decision 5).
 *
 * The exact fingerprint hashes the CSV cell strings as written. The normalized
 * fingerprint is the fallback when Salesforce echoes a value in another form,
 * for example `TRUE` for `true`, `1` for `1.0`, or `Z` for `+0000`.
 */
import { createHash } from 'node:crypto'

const NUMERIC_TYPES = new Set(['int', 'long', 'double', 'currency', 'percent'])

/** Exponents beyond this are left as written rather than expanded. */
const MAX_EXPONENT = 400

function sha256Json(values: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex')
}

/** SHA-256 of `JSON.stringify(values)`, where `values` are the CSV cells in header order. */
export function exactFingerprint(values: readonly string[]): string {
  return sha256Json(values)
}

/**
 * Canonical decimal form of a number string, computed on the digits so values
 * with more than 15 significant digits keep their precision. Returns `null`
 * when the string is not a plain decimal number.
 */
export function canonicalNumber(value: string): string | null {
  const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(value)
  if (match === null) return null
  const [, sign, intPart = '', fracPart = '', expPart] = match
  if (intPart.length === 0 && fracPart.length === 0) return null
  const exponent = expPart === undefined ? 0 : Number(expPart)
  if (Math.abs(exponent) > MAX_EXPONENT) return null

  let digits = intPart + fracPart
  let point = intPart.length + exponent
  const leading = digits.length - digits.replace(/^0+/, '').length
  digits = digits.slice(leading)
  point -= leading
  digits = digits.replace(/0+$/, '')
  if (digits.length === 0) return '0'

  let body: string
  if (point <= 0) body = `0.${'0'.repeat(-point)}${digits}`
  else if (point >= digits.length) body = digits + '0'.repeat(point - digits.length)
  else body = `${digits.slice(0, point)}.${digits.slice(point)}`
  return sign === '-' ? `-${body}` : body
}

const DATETIME =
  /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|[+-]\d{2}(?::?\d{2})?)?$/i

/**
 * UTC ISO form (`YYYY-MM-DDTHH:mm:ss.sssZ`) of a date-time string. A value
 * without an offset is read as UTC. Returns `null` when it cannot be parsed.
 */
export function canonicalDateTime(value: string): string | null {
  const match = DATETIME.exec(value)
  if (match === null) return null
  const [, date, time, offset] = match
  let zone = 'Z'
  if (offset !== undefined && offset.toUpperCase() !== 'Z') {
    const digits = offset.slice(1).replace(':', '')
    zone = `${offset[0]}${digits.slice(0, 2)}:${digits.slice(2) || '00'}`
  }
  const ms = Date.parse(`${date}T${time}${zone}`)
  return Number.isNaN(ms) ? null : new Date(ms).toISOString()
}

/** Normalize one cell by its Salesforce field type. Unknown types are only trimmed. */
export function normalizeValue(value: string, type: string | null | undefined): string {
  const trimmed = value.trim()
  if (trimmed.length === 0) return ''
  const kind = type?.toLowerCase()
  if (kind === 'boolean') return trimmed.toLowerCase()
  if (kind !== undefined && NUMERIC_TYPES.has(kind)) return canonicalNumber(trimmed) ?? trimmed
  if (kind === 'datetime') return canonicalDateTime(trimmed) ?? trimmed
  return trimmed
}

/**
 * SHA-256 of the normalized cells in header order. `types[i]` is the field
 * type of `values[i]`; a missing type treats the cell as text.
 */
export function normalizedFingerprint(
  values: readonly string[],
  types: readonly (string | null | undefined)[],
): string {
  return sha256Json(values.map((value, i) => normalizeValue(value, types[i])))
}
