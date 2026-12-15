/**
 * Pure rules for scratch org deletion and "Clean up expired"
 * (org-lifecycle-management R7.2, R7.3, R7.9).
 *
 * No I/O: the OrgLifecycleService supplies the `sf org list` snapshots and
 * the `ActiveScratchOrg` record ids, then runs the planned command.
 */

/** The fields of an Authorized_Org these rules read. `AuthorizedOrg` satisfies it. */
export type ListedOrg = {
  username: string
  isScratch: boolean
}

/**
 * A scratch org the Local_User asked to delete. `recordId` is the
 * `ActiveScratchOrg` record id in the Designated_Dev_Hub, or null when the
 * Dev Hub list did not include the org.
 */
export type DeletionTarget = {
  username: string
  recordId: string | null
}

export type DeletionPlan =
  /** R7.2: the org is authorized locally, so run `sf org delete scratch --target-org <org> --no-prompt`. */
  | { kind: 'cli'; org: string }
  /** R7.3: the org is not authorized locally, so delete its `ActiveScratchOrg` record in the Dev Hub. */
  | { kind: 'record'; recordId: string }
  /** Neither path is possible: not in `sf org list` and no `ActiveScratchOrg` record is known. */
  | { kind: 'not_found' }

/** Salesforce usernames are case-insensitive, and the CLI stores them lowercased. */
function usernameKey(username: string): string {
  return username.toLowerCase()
}

/**
 * Chooses how to delete one scratch org. When the username is in `sf org list`
 * the plan is a CLI delete on the listed username; otherwise it is a record
 * delete on the `ActiveScratchOrg` id.
 */
export function planDeletion(target: DeletionTarget, orgList: readonly ListedOrg[]): DeletionPlan {
  const key = usernameKey(target.username)
  const listed = orgList.find((org) => usernameKey(org.username) === key)
  if (listed) return { kind: 'cli', org: listed.username }
  if (target.recordId !== null && target.recordId !== '') return { kind: 'record', recordId: target.recordId }
  return { kind: 'not_found' }
}

/**
 * The scratch org usernames present in `before` and absent from `after`, the
 * authorizations that `sf org list --clean` removed (R7.9). Usernames keep the
 * spelling and order of `before`, without duplicates.
 */
export function cleanupDiff(before: readonly ListedOrg[], after: readonly ListedOrg[]): string[] {
  const remaining = new Set(after.map((org) => usernameKey(org.username)))
  const seen = new Set<string>()
  const removed: string[] = []
  for (const org of before) {
    if (!org.isScratch) continue
    const key = usernameKey(org.username)
    if (remaining.has(key) || seen.has(key)) continue
    seen.add(key)
    removed.push(org.username)
  }
  return removed
}
