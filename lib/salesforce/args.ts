/**
 * Validators for values that become Salesforce CLI arguments.
 *
 * Every gateway method runs its inputs through these checks before building
 * an argument list, so no value can be read as a flag or as shell syntax.
 */

/**
 * The org fields the validators need. Structurally compatible with the
 * `AuthorizedOrg` type the Org_Gateway exposes.
 */
export interface KnownOrg {
  username: string
  alias?: string | null
}

/**
 * `Type:FullName`. The type is a Salesforce metadata type name. The full name
 * uses letters, digits, underscores, periods, hyphens, and forward slashes and
 * cannot start with `-`, so it never looks like a CLI flag (Req 4.3).
 */
export const METADATA_ID = /^[A-Za-z][A-Za-z0-9]*:[A-Za-z0-9_][A-Za-z0-9_.\/-]*$/

/** True when `value` is a safe `Type:FullName` metadata identifier (Req 4.3). */
export function isValidMetadataId(value: string): boolean {
  return typeof value === 'string' && METADATA_ID.test(value)
}

/** Builds the change id `Type:FullName` (Req 7.7). */
export function formatChangeId(type: string, fullName: string): string {
  return `${type}:${fullName}`
}

/**
 * Splits a change id into its type and full name. Returns `null` when the id
 * is not a valid metadata identifier.
 */
export function parseChangeId(id: string): { type: string; fullName: string } | null {
  if (!isValidMetadataId(id)) return null
  // The full-name character class excludes `:`, so the first colon is the separator.
  const separator = id.indexOf(':')
  return { type: id.slice(0, separator), fullName: id.slice(separator + 1) }
}

/** A Salesforce API version such as `62.0`. It goes into REST paths, so nothing else is accepted. */
export const API_VERSION_PATTERN = /^[1-9][0-9]{0,2}\.[0-9]$/

/** Thrown when an org argument is not the username or alias of an authorized org. */
export class UnknownOrgError extends Error {
  readonly code = 'unknown_org' as const
  readonly value: string

  constructor(value: string) {
    super('The org is not in the list of orgs authorized in the Salesforce CLI.')
    this.name = 'UnknownOrgError'
    this.value = value
  }
}

/**
 * Returns `value` when it equals the username or alias of one of `orgs`
 * (the result of the most recent `sf org list`). Throws `UnknownOrgError`
 * otherwise (Req 4.2). Empty strings never match.
 */
export function assertKnownOrg(value: string, orgs: readonly KnownOrg[]): string {
  if (typeof value === 'string' && value !== '') {
    for (const org of orgs) {
      if (org.username === value || (org.alias != null && org.alias === value)) {
        return value
      }
    }
  }
  throw new UnknownOrgError(String(value))
}
