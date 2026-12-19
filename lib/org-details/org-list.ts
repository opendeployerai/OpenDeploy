/**
 * The shared Org_List (org-metadata-cache R8): the environment registry, the
 * Salesforce gateway, the org lifecycle gateway, and the data gateway all read
 * `sf org list` through the one `org_list` Stored_Copy, so one read serves
 * every consumer and every successful read updates the shared copy (R8.1,
 * R8.2). Each consumer passes its own loader (its way of running
 * `sf org list`); concurrent reads join one load whichever loader started it.
 *
 * Pure of I/O apart from the service: no `child_process`, so sample mode can
 * import it.
 */

import { assertKnownOrg, UnknownOrgError } from '../salesforce/args'
import type { AuthorizedOrg } from '../salesforce/gateway'
import { detailKeys } from './kinds'
import { readDetail, type DetailCollector } from './detail-meta'
import { getOrgDetailService, type DetailEnvelope, type OrgDetailService } from './service'

export type OrgListLoader = () => Promise<AuthorizedOrg[]>

export type OrgListOptions = {
  /** Read `sf org list` regardless of the copy's age. */
  refresh?: boolean
  /** The loader's timeout, for the service's lease. */
  timeoutMs?: number
  /** Defaults to the process-wide `getOrgDetailService()`. */
  service?: OrgDetailService
  /**
   * Records the envelope for the route's `detail`, and returns the Stored_Copy
   * when a read fails while one exists (R3.8, R7.1).
   */
  detail?: DetailCollector
}

/**
 * The Org_List envelope: the Stored_Copy when fresh, the stale copy with a
 * Background_Refresh when stale, and a read when missing or on `refresh`.
 *
 * Without `detail`, a failed read that has a Stored_Copy rethrows the loader's
 * own error (for example `OrgGatewayError`), so callers keep their current
 * error responses.
 */
export async function getOrgList(load: OrgListLoader, options: OrgListOptions = {}): Promise<DetailEnvelope<AuthorizedOrg[]>> {
  const service = options.service ?? getOrgDetailService()
  const { kind, scope, key } = detailKeys.orgList()
  return readDetail(
    kind,
    () => service.get(kind, scope, key, load, { refresh: options.refresh, timeoutMs: options.timeoutMs }),
    options.detail,
  )
}

export type KnownOrgMatch = {
  /** The org argument as given (a username or alias), safe to pass to `sf`. */
  target: string
  /** The org's username, for keys. */
  username: string
}

function match(value: string, orgs: readonly AuthorizedOrg[]): KnownOrgMatch {
  const target = assertKnownOrg(value, orgs)
  const org = orgs.find((o) => o.username === target || (o.alias !== null && o.alias === target)) as AuthorizedOrg
  return { target, username: org.username }
}

/**
 * Checks `value` against the shared Org_List. When the name is not in the
 * Stored_Copy, performs one Refresh before throwing `UnknownOrgError` (R8.4).
 * With no Stored_Copy, the first read is the only one.
 */
export async function resolveKnownOrg(value: string, load: OrgListLoader, options: Omit<OrgListOptions, 'refresh'> = {}): Promise<KnownOrgMatch> {
  const service = options.service ?? getOrgDetailService()
  const { kind, scope, key } = detailKeys.orgList()
  const hadCopy = (await service.peek(kind, scope, key)) !== null
  const listed = await getOrgList(load, { ...options, service })
  try {
    return match(value, listed.value)
  } catch (error) {
    if (!(error instanceof UnknownOrgError) || !hadCopy) throw error
  }
  return match(value, (await getOrgList(load, { ...options, service, refresh: true })).value)
}
