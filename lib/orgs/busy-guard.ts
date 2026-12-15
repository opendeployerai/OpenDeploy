/**
 * BusyGuard (R7.5, R11.10, R12.4).
 *
 * Pure checks that run before an Org_Operation is inserted, so the service can
 * name what is already using the target. The `org_operations` partial unique
 * index on `(mode, target_key)` still catches races between processes.
 */

import {
  ACTIVE_ORG_OPERATION_STATUSES,
  type OrgOperationKind,
  type OrgOperationStatus,
} from '../storage/types'

/** What an Org_Operation acts on. */
export type OrgTarget =
  | { kind: 'org'; username: string }
  | { kind: 'sandbox'; productionOrgId: string; name: string }
  | { kind: 'alias'; alias: string }

/**
 * The stable key stored in `org_operations.target_key` and `related_keys`.
 * Usernames and aliases are case-insensitive; Sandbox_Names are stored upper case.
 */
export function targetKey(t: OrgTarget): string {
  switch (t.kind) {
    case 'org':
      return `org:${t.username.trim().toLowerCase()}`
    case 'sandbox':
      return `sandbox:${t.productionOrgId.trim()}:${t.name.trim().toUpperCase()}`
    case 'alias':
      return `alias:${t.alias.trim().toLowerCase()}`
  }
}

/** The fields of an Org_Operation the guard reads. */
export type GuardOperation = {
  id: string
  kind: OrgOperationKind
  targetKey: string
  relatedKeys: readonly string[]
  /** Display label; used to name the blocker when present. */
  targetLabel?: string
  /** When present, operations that are not active are ignored. */
  status?: OrgOperationStatus
}

/** The fields of a running deployment the guard reads. */
export type GuardDeployment = { id: string; name: string; targetUsername: string }

export type Blocker = { kind: 'operation' | 'deployment'; id: string; name: string }

function operationName(op: GuardOperation): string {
  const label = op.targetLabel?.trim()
  return label ? `${op.kind} ${label}` : op.kind
}

/**
 * Returns the first active operation whose target key or related keys contain
 * the target's key, else the first running deployment whose target username
 * matches an org target, else null.
 */
export function findBlocker(
  target: OrgTarget,
  active: readonly GuardOperation[],
  runningDeployments: readonly GuardDeployment[],
): Blocker | null {
  const key = targetKey(target)

  for (const op of active) {
    if (op.status !== undefined && !ACTIVE_ORG_OPERATION_STATUSES.includes(op.status)) continue
    if (op.targetKey === key || op.relatedKeys.includes(key)) {
      return { kind: 'operation', id: op.id, name: operationName(op) }
    }
  }

  if (target.kind === 'org') {
    for (const d of runningDeployments) {
      if (targetKey({ kind: 'org', username: d.targetUsername }) === key) {
        return { kind: 'deployment', id: d.id, name: d.name }
      }
    }
  }

  return null
}
