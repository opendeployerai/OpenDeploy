/**
 * Pure sandbox helpers (design "lib/orgs/sandboxes.ts").
 *
 * - `joinSandboxes` joins `SandboxInfo` and `SandboxProcess` records into one
 *   row per sandbox with its latest status and copy progress (Req 10.1, 10.2).
 * - `sandboxStatusKind` maps a `SandboxProcess.Status` to in progress,
 *   completed, or failed for the operation monitor (Req 10.8, 10.10).
 * - `findSandboxUsername` finds the authorized org of a sandbox by the
 *   `.<name in lower case>` username suffix Salesforce gives sandbox users
 *   (Req 11.7).
 *
 * No runtime imports, so the browser bundle and sample mode may use it.
 */

import type { SandboxInfoRecord, SandboxProcessRecord } from './gateway'

// ---------------------------------------------------------------------------
// Status mapping

export type SandboxStatusKind = 'in_progress' | 'completed' | 'failed'

/**
 * `Completed` means the copy is done and the monitor runs `resumeSandbox`.
 * Statuses that start with `Error`, and `Discarded`, mean the operation failed.
 * Every other status (`Pending`, `Processing`, `Copying`, `Activating`, ...)
 * means keep polling. The comparison ignores case and surrounding spaces.
 */
export function sandboxStatusKind(status: string): SandboxStatusKind {
  const value = status.trim().toLowerCase()
  if (value === 'completed') return 'completed'
  if (value.startsWith('error') || value === 'discarded') return 'failed'
  return 'in_progress'
}

// ---------------------------------------------------------------------------
// Sandbox list

export type SandboxRow = SandboxInfoRecord & {
  /** Status of the latest matching `SandboxProcess`, or null when none matches. */
  status: string | null
  /** Copy progress (0 to 100) of the latest matching `SandboxProcess`, or null. */
  copyProgress: number | null
  /** `CreatedDate` of the latest matching `SandboxProcess`, or null. */
  processCreatedDate: string | null
  /** `sandboxStatusKind(status)`, or null when no process matches. */
  statusKind: SandboxStatusKind | null
}

/** Milliseconds for a `CreatedDate`, or -Infinity when it is missing or unparseable. */
function createdTime(value: string): number {
  const time = Date.parse(value)
  return Number.isNaN(time) ? Number.NEGATIVE_INFINITY : time
}

/**
 * True when `candidate` was created after `current`. Unparseable dates sort
 * first. When both are unparseable or equal in time, the ISO strings decide,
 * and an exact tie keeps the record seen first.
 */
function isLater(candidate: SandboxProcessRecord, current: SandboxProcessRecord): boolean {
  const a = createdTime(candidate.createdDate)
  const b = createdTime(current.createdDate)
  if (a !== b) return a > b
  return candidate.createdDate > current.createdDate
}

/**
 * One row per `SandboxInfo`, in input order. Each row takes its status and
 * copy progress from the process with the latest `CreatedDate` among those
 * whose name matches ignoring case, or none when no process matches
 * (Req 10.1, 10.2; design Property 19).
 */
export function joinSandboxes(infos: SandboxInfoRecord[], processes: SandboxProcessRecord[]): SandboxRow[] {
  const latest = new Map<string, SandboxProcessRecord>()
  for (const process of processes) {
    const key = process.name.toLowerCase()
    const current = latest.get(key)
    if (!current || isLater(process, current)) latest.set(key, process)
  }
  return infos.map((info) => {
    const process = latest.get(info.name.toLowerCase())
    return {
      ...info,
      status: process ? process.status : null,
      copyProgress: process ? process.copyProgress : null,
      processCreatedDate: process ? process.createdDate : null,
      statusKind: process ? sandboxStatusKind(process.status) : null,
    }
  })
}

// ---------------------------------------------------------------------------
// Username lookup

/** The fields of an `AuthorizedOrg` the lookup reads. */
export type SandboxCandidateOrg = { username: string; isSandbox?: boolean }

/** `<production username>.<name in lower case>`, the username Salesforce gives the copied user. */
export function sandboxUsernameFor(productionUsername: string, name: string): string {
  return `${productionUsername}.${name.toLowerCase()}`
}

/**
 * The username of the authorized org for sandbox `name` of the Production_Org,
 * or null when it is not authorized in the Salesforce_CLI (Req 11.7).
 *
 * Usernames are compared ignoring case. An org whose username equals
 * `<productionUsername>.<name>` wins. Otherwise the sandbox orgs whose
 * username ends with `.<name>` are candidates, and exactly one must exist:
 * two sandboxes of different Production_Orgs can share a name, and picking
 * the wrong one would delete the wrong org, so an ambiguous match is null.
 */
export function findSandboxUsername(
  orgs: readonly SandboxCandidateOrg[],
  name: string,
  productionUsername: string | null = null,
): string | null {
  const lowerName = name.trim().toLowerCase()
  if (!lowerName) return null

  if (productionUsername) {
    const expected = sandboxUsernameFor(productionUsername.trim(), lowerName).toLowerCase()
    const exact = orgs.find((org) => org.username.toLowerCase() === expected)
    if (exact) return exact.username
  }

  const suffix = `.${lowerName}`
  const matches = orgs.filter((org) => {
    if (org.isSandbox === false) return false
    const username = org.username.toLowerCase()
    return username.length > suffix.length && username.endsWith(suffix)
  })
  return matches.length === 1 ? matches[0].username : null
}
