/**
 * Pure validators for org lifecycle inputs (Org_Alias, Custom domain URL,
 * Scratch_Org_Duration, Apex test class name, Sandbox_Name, Salesforce record
 * id, and typed confirmations).
 *
 * Every user-supplied value must pass one of these before it is placed in a CLI
 * argument list or a SOQL string (Req 14.2, 14.4). Each validator returns the
 * same shape as `validateLabel`: `{ ok: true, value }` or
 * `{ ok: false, rule, message }`, where `message` explains the broken rule.
 */

export type Validation<T, R extends string> =
  | { ok: true; value: T }
  | { ok: false; rule: R; message: string }

function reject<R extends string>(rule: R, message: string): { ok: false; rule: R; message: string } {
  return { ok: false, rule, message }
}

// ---------------------------------------------------------------------------
// Org_Alias (Req 1.5)

export const ORG_ALIAS_MAX_LENGTH = 80
export const ORG_ALIAS_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/

export type OrgAliasRule = 'empty' | 'too_long' | 'start' | 'characters' | 'duplicate'

/**
 * Checks `alias` against the Org_Alias rules and that it does not equal
 * (case-sensitive, as the CLI compares) the alias of another Authorized_Org.
 * The alias is not trimmed: surrounding spaces break the character rule.
 */
export function validateOrgAlias(
  alias: string,
  existingAliases: readonly string[],
): Validation<string, OrgAliasRule> {
  if (alias.length === 0) return reject('empty', 'Enter an alias for the org.')
  if (alias.length > ORG_ALIAS_MAX_LENGTH) {
    return reject(
      'too_long',
      `Aliases can be at most ${ORG_ALIAS_MAX_LENGTH} characters; this one has ${alias.length}.`,
    )
  }
  if (!/^[A-Za-z0-9]/.test(alias)) {
    return reject('start', 'Aliases must start with a letter or digit.')
  }
  if (!ORG_ALIAS_PATTERN.test(alias)) {
    return reject('characters', 'Aliases may contain only letters, digits, underscores, periods, and hyphens.')
  }
  if (existingAliases.includes(alias)) {
    return reject('duplicate', `Another connected org already uses the alias "${alias}".`)
  }
  return { ok: true, value: alias }
}

// ---------------------------------------------------------------------------
// Custom domain URL (Req 1.6)

export const CUSTOM_DOMAIN_SUFFIXES = ['.salesforce.com', '.force.com', '.salesforce.mil'] as const

export type CustomDomainRule = 'invalid' | 'https' | 'credentials' | 'query' | 'fragment' | 'path' | 'host'

/**
 * Parses `url` and checks it is a bare `https` origin whose host ends in an
 * allowed Salesforce suffix with at least one label before it. On success the
 * value is the normalized origin, for example `https://acme.my.salesforce.com`.
 */
export function validateCustomDomain(url: string): Validation<string, CustomDomainRule> {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return reject('invalid', 'Enter a full URL, for example https://yourdomain.my.salesforce.com.')
  }
  if (parsed.protocol !== 'https:') {
    return reject('https', 'The URL must use https.')
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return reject('credentials', 'The URL must not contain a user name or password.')
  }
  if (parsed.search !== '') {
    return reject('query', 'The URL must not contain a query (the part after "?").')
  }
  if (parsed.hash !== '') {
    return reject('fragment', 'The URL must not contain a fragment (the part after "#").')
  }
  if (parsed.pathname !== '' && parsed.pathname !== '/') {
    return reject('path', 'The URL must not contain a path. Enter only the domain.')
  }
  if (!hasAllowedSuffix(parsed.hostname)) {
    return reject('host', 'The domain must end in .salesforce.com, .force.com, or .salesforce.mil.')
  }
  return { ok: true, value: parsed.origin }
}

function hasAllowedSuffix(hostname: string): boolean {
  const host = hostname.toLowerCase()
  return CUSTOM_DOMAIN_SUFFIXES.some((suffix) => {
    if (!host.endsWith(suffix)) return false
    const prefix = host.slice(0, host.length - suffix.length)
    return prefix.length > 0 && prefix.split('.').every((label) => label.length > 0)
  })
}

// ---------------------------------------------------------------------------
// Scratch_Org_Duration (Req 6.4, 6.5)

export const DEFAULT_SCRATCH_DURATION_DAYS = 7
export const MIN_SCRATCH_DURATION_DAYS = 1
export const MAX_SCRATCH_DURATION_DAYS = 30

export type DurationRule = 'range'

/**
 * Checks the Scratch_Org_Duration is an integer from 1 to 30. An omitted value
 * (`undefined` or `null`) resolves to 7 days.
 */
export function validateDuration(n?: number | null): Validation<number, DurationRule> {
  if (n === undefined || n === null) return { ok: true, value: DEFAULT_SCRATCH_DURATION_DAYS }
  if (typeof n !== 'number' || !Number.isInteger(n) || n < MIN_SCRATCH_DURATION_DAYS || n > MAX_SCRATCH_DURATION_DAYS) {
    return reject(
      'range',
      `The duration must be a whole number of days from ${MIN_SCRATCH_DURATION_DAYS} to ${MAX_SCRATCH_DURATION_DAYS}.`,
    )
  }
  return { ok: true, value: n }
}

// ---------------------------------------------------------------------------
// Apex test class name (Req 9.3)

export const APEX_CLASS_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,254}$/

export type ApexClassNameRule = 'format'

export function validateApexClassName(name: string): Validation<string, ApexClassNameRule> {
  if (!APEX_CLASS_NAME_PATTERN.test(name)) {
    const shown = name.length > 60 ? `${name.slice(0, 60)}…` : name
    return reject(
      'format',
      `"${shown}" is not a valid Apex class name. Use 1 to 255 letters, digits, and underscores, starting with a letter.`,
    )
  }
  return { ok: true, value: name }
}

// ---------------------------------------------------------------------------
// Sandbox_Name (Req 10.4)

export const SANDBOX_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9]{0,9}$/

export type SandboxNameRule = 'format' | 'duplicate'

/**
 * Checks `name` against the Sandbox_Name rules and that no existing Sandbox of
 * the same Production_Org has the same name, ignoring case.
 */
export function validateSandboxName(
  name: string,
  existing: readonly string[],
): Validation<string, SandboxNameRule> {
  if (!SANDBOX_NAME_PATTERN.test(name)) {
    return reject('format', 'Sandbox names must be 1 to 10 letters and digits, starting with a letter.')
  }
  const lower = name.toLowerCase()
  const clash = existing.find((other) => other.toLowerCase() === lower)
  if (clash !== undefined) {
    return reject(
      'duplicate',
      `A sandbox named "${clash}" already exists in this production org. Names must be unique, ignoring case.`,
    )
  }
  return { ok: true, value: name }
}

// ---------------------------------------------------------------------------
// Salesforce record id (Req 14.4)

/** Same pattern as `SALESFORCE_ID` in `lib/salesforce/cli-gateway.ts`. */
export const SALESFORCE_ID_PATTERN = /^[A-Za-z0-9]{15}(?:[A-Za-z0-9]{3})?$/

export type SalesforceIdRule = 'format'

export function isSalesforceId(id: string): Validation<string, SalesforceIdRule> {
  if (!SALESFORCE_ID_PATTERN.test(id)) {
    return reject('format', 'A Salesforce record id must be 15 or 18 letters and digits.')
  }
  return { ok: true, value: id }
}

// ---------------------------------------------------------------------------
// Typed confirmation (Req 11.1, 11.5, 11.9)

export type ConfirmationRule = 'mismatch'

/** Passes only when `typed === expected`, with no trimming or case folding. */
export function checkTypedConfirmation(typed: string, expected: string): Validation<string, ConfirmationRule> {
  if (typed !== expected) {
    return reject('mismatch', `Type ${expected} exactly to confirm.`)
  }
  return { ok: true, value: typed }
}
