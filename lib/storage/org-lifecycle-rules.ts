// Checks shared by MemoryOrgLifecycleStore and SqliteOrgLifecycleStore
// (migration 6), so both backends refuse the same values with the same
// StorageConstraintError and store the same normalized values. The migration 6
// CHECKs and the `org_operations_one_active` index are the backstop.

import { StorageConstraintError } from './errors'
import {
  ACTIVE_ORG_OPERATION_STATUSES,
  FINAL_ORG_OPERATION_STATUSES,
  ORG_OPERATION_KINDS,
  type NewManagedScratchOrg,
  type NewOrgOperation,
  type OrgOperationPatch,
  type OrgOperationStatus,
  type OrgSourceMode,
} from './types'

const MODES: readonly OrgSourceMode[] = ['cli', 'sample']
const ORG_OPERATION_STATUSES: readonly OrgOperationStatus[] = [
  ...ACTIVE_ORG_OPERATION_STATUSES,
  ...FINAL_ORG_OPERATION_STATUSES,
]

function invalid(message: string): StorageConstraintError {
  return new StorageConstraintError('org_operation_value_invalid', message)
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string')
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value !== ''
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isEpochOrNull(value: unknown): boolean {
  return value === null || (typeof value === 'number' && Number.isSafeInteger(value))
}

/**
 * The value as it reads back from a JSON column: both backends store this, so
 * `undefined` fields and class instances come back the same way.
 */
export function jsonValue<T>(value: T): T {
  const text = JSON.stringify(value)
  if (text === undefined) throw invalid('An org operation value must be JSON.')
  return JSON.parse(text) as T
}

export function assertMode(mode: OrgSourceMode): void {
  if (!MODES.includes(mode)) throw invalid(`Unknown org data source mode ${String(mode)}.`)
}

export function isFinalStatus(status: OrgOperationStatus): boolean {
  return FINAL_ORG_OPERATION_STATUSES.includes(status)
}

export function isActiveStatus(status: OrgOperationStatus): boolean {
  return ACTIVE_ORG_OPERATION_STATUSES.includes(status)
}

function assertStatus(status: unknown): void {
  if (!ORG_OPERATION_STATUSES.includes(status as OrgOperationStatus)) {
    throw invalid(`Unknown org operation status ${String(status)}.`)
  }
}

/** The insert values with defaults applied and JSON values normalized. */
export type NormalizedNewOrgOperation = Required<NewOrgOperation>

export function normalizeNewOperation(input: NewOrgOperation): NormalizedNewOrgOperation {
  assertMode(input.mode)
  if (!ORG_OPERATION_KINDS.includes(input.kind)) {
    throw invalid(`Unknown org operation kind ${String(input.kind)}.`)
  }
  const status = input.status ?? 'pending'
  assertStatus(status)
  if (input.actor !== 'user' && input.actor !== 'agent') {
    throw invalid(`Unknown org operation actor ${String(input.actor)}.`)
  }
  if (!isNonEmptyString(input.targetKey)) throw invalid('An org operation needs a target key.')
  if (typeof input.targetLabel !== 'string') throw invalid('An org operation needs a target label.')
  const relatedKeys = input.relatedKeys ?? []
  if (!isStringArray(relatedKeys)) throw invalid('Related target keys must be a list of strings.')
  if (!isPlainObject(input.params)) throw invalid('Org operation params must be an object.')
  for (const field of ['parentOrg', 'projectId', 'jobRef', 'ownerId'] as const) {
    const value = input[field]
    if (value !== undefined && value !== null && typeof value !== 'string') {
      throw invalid(`The org operation ${field} must be a string or null.`)
    }
  }
  return {
    mode: input.mode,
    kind: input.kind,
    status,
    targetKey: input.targetKey,
    targetLabel: input.targetLabel,
    relatedKeys: [...relatedKeys],
    params: jsonValue(input.params),
    actor: input.actor,
    parentOrg: input.parentOrg ?? null,
    projectId: input.projectId ?? null,
    jobRef: input.jobRef ?? null,
    ownerId: input.ownerId ?? null,
  }
}

/** The patch with `undefined` fields dropped and JSON values normalized. */
export function normalizePatch(patch: OrgOperationPatch): OrgOperationPatch {
  const out: OrgOperationPatch = {}
  if (patch.status !== undefined) {
    assertStatus(patch.status)
    out.status = patch.status
  }
  for (const field of ['jobRef', 'errorMessage', 'ownerId'] as const) {
    const value = patch[field]
    if (value === undefined) continue
    if (value !== null && typeof value !== 'string') {
      throw invalid(`The org operation ${field} must be a string or null.`)
    }
    out[field] = value
  }
  for (const field of ['lastPolledAt', 'nextAttemptAt'] as const) {
    const value = patch[field]
    if (value === undefined) continue
    if (!isEpochOrNull(value)) throw invalid(`The org operation ${field} must be epoch milliseconds or null.`)
    out[field] = value
  }
  if (patch.pollFailures !== undefined) {
    if (!Number.isSafeInteger(patch.pollFailures) || patch.pollFailures < 0) {
      throw invalid('Poll failures must be a whole number from 0.')
    }
    out.pollFailures = patch.pollFailures
  }
  if (patch.params !== undefined) {
    if (!isPlainObject(patch.params)) throw invalid('Org operation params must be an object.')
    out.params = jsonValue(patch.params)
  }
  if (patch.progress !== undefined) out.progress = patch.progress === null ? null : jsonValue(patch.progress)
  if (patch.result !== undefined) out.result = patch.result === null ? null : jsonValue(patch.result)
  return out
}

/**
 * finishedAt after a status change (R12.7): set to `now` when the status
 * becomes final, kept when a final status changes to another final status,
 * and cleared when the status is active again.
 */
export function nextFinishedAt(
  previous: { status: OrgOperationStatus; finishedAt: string | null },
  status: OrgOperationStatus,
  now: () => string,
): string | null {
  if (!isFinalStatus(status)) return null
  if (isFinalStatus(previous.status) && previous.finishedAt !== null) return previous.finishedAt
  return now()
}

export function targetBusyError(targetKey: string, activeId: string | null): StorageConstraintError {
  const by = activeId ? ` (${activeId})` : ''
  return new StorageConstraintError(
    'org_operation_target_busy',
    `Another org operation${by} is already active for ${targetKey}.`,
  )
}

export function assertNewScratchOrg(input: NewManagedScratchOrg): void {
  assertMode(input.mode)
  for (const field of ['username', 'orgId', 'devHubUsername', 'expirationDate'] as const) {
    if (!isNonEmptyString(input[field])) {
      throw new StorageConstraintError('org_operation_value_invalid', `A managed scratch org needs ${field}.`)
    }
  }
}

export function scratchOrgExistsError(username: string): StorageConstraintError {
  return new StorageConstraintError(
    'managed_scratch_org_exists',
    `The scratch org ${username} is already recorded.`,
  )
}

/** `undefined` and non-finite mean no limit; otherwise a whole number from 0. */
export function operationsLimit(limit: number | undefined): number | null {
  if (limit === undefined || !Number.isFinite(limit)) return null
  return Math.max(0, Math.floor(limit))
}

/** Binary (code unit) order, as SQLite's default collation sorts text. */
export function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}
