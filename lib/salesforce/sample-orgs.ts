/**
 * The sample org list: the five built-in sample orgs and the orgs that sample
 * mode simulates at runtime (org-lifecycle-management R15.1).
 *
 * `SampleOrgGateway` (`./sample-gateway.ts`) reports both in `listOrgs`, and
 * `SampleLifecycleGateway` (`lib/orgs/sample-gateway.ts`) adds and removes the
 * simulated ones when it simulates a login, a scratch org, or a sandbox.
 *
 * This module has only type imports, so the sample lifecycle gateway can use
 * it without loading storage, the CLI_Runner, or `child_process`.
 */

import type { SampleOrgKey } from '../source-org'
import type { AuthorizedOrg } from './gateway'

export type SampleOrg = AuthorizedOrg & { environment: SampleOrgKey }

function sampleOrg(environment: SampleOrgKey, orgId: string, isSandbox: boolean, isDevHub = false): SampleOrg {
  return {
    environment,
    username: `sample-${environment}@opendeploy.sample`,
    alias: `sample-${environment}`,
    orgId,
    instanceUrl: null,
    isSandbox,
    isScratch: false,
    connectedStatus: 'Connected',
    isDevHub,
    isExpired: false,
    expirationDate: null,
  }
}

export const SAMPLE_ORGS: readonly SampleOrg[] = [
  sampleOrg('dev', '00DSAMPLE0000000DEV', true),
  sampleOrg('qa', '00DSAMPLE00000000QA', true),
  sampleOrg('uat', '00DSAMPLE0000000UAT', true),
  sampleOrg('hotfix', '00DSAMPLE0000HOTFIX', true),
  // The sample production org is the sample Dev_Hub (org-lifecycle-management R15.1).
  sampleOrg('prod', '00DSAMPLE000000PROD', false, true),
]

/** The sample Dev_Hub and the sample Production_Org: both are `sample-prod`. */
export const SAMPLE_DEV_HUB_USERNAME = 'sample-prod@opendeploy.sample'
export const SAMPLE_PRODUCTION_USERNAME = SAMPLE_DEV_HUB_USERNAME

/** A copy of a built-in sample org without the `environment` key. */
export function toAuthorizedOrg(entry: AuthorizedOrg): AuthorizedOrg {
  return {
    username: entry.username,
    alias: entry.alias,
    orgId: entry.orgId,
    instanceUrl: entry.instanceUrl,
    isSandbox: entry.isSandbox,
    isScratch: entry.isScratch,
    connectedStatus: entry.connectedStatus,
    isDevHub: entry.isDevHub,
    isExpired: entry.isExpired,
    expirationDate: entry.expirationDate,
  }
}

// ---------------------------------------------------------------------------
// Simulated orgs

/** Stored on globalThis so Next.js dev reloads and separate route bundles share one list. */
const SIMULATED_KEY = Symbol.for('opendeploy.sampleSimulatedOrgs')

type Holder = { [SIMULATED_KEY]?: Map<string, AuthorizedOrg> }

function simulated(): Map<string, AuthorizedOrg> {
  const holder = globalThis as Holder
  let orgs = holder[SIMULATED_KEY]
  if (!orgs) {
    orgs = new Map()
    holder[SIMULATED_KEY] = orgs
  }
  return orgs
}

/** The orgs simulated at runtime, in the order they were added. */
export function listSimulatedOrgs(): AuthorizedOrg[] {
  return [...simulated().values()].map(toAuthorizedOrg)
}

/** Adds a simulated org, or replaces the one with the same username. */
export function putSimulatedOrg(org: AuthorizedOrg): void {
  simulated().set(org.username, toAuthorizedOrg(org))
}

/** Removes a simulated org. Returns false when no simulated org has that username. */
export function removeSimulatedOrg(username: string): boolean {
  return simulated().delete(username)
}

/** Finds a simulated org by username or alias. */
export function findSimulatedOrg(value: string): AuthorizedOrg | null {
  if (typeof value !== 'string' || value === '') return null
  for (const org of simulated().values()) {
    if (org.username === value || (org.alias !== null && org.alias === value)) return toAuthorizedOrg(org)
  }
  return null
}

/** The built-in sample orgs followed by the simulated ones, as `sf org list` would report them. */
export function listAllSampleOrgs(): AuthorizedOrg[] {
  const base = new Set(SAMPLE_ORGS.map((org) => org.username))
  return [...SAMPLE_ORGS.map(toAuthorizedOrg), ...listSimulatedOrgs().filter((org) => !base.has(org.username))]
}

/** Test hook: forget every simulated org. */
export function resetSimulatedOrgsForTests(): void {
  simulated().clear()
}
