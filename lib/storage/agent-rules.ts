// Rules of the agent namespaces shared by MemoryStorage and SqliteStorage
// (mcp-server spec, migration 4).
//
// Both backends run these checks before writing, so they refuse the same
// values with the same StorageConstraintError and message. The migration 4
// CHECKs and indexes stay as a backstop in SQLite.

import type { AgentJobRecord } from '../../mcp/jobs/service'
import type { ApprovalStatus } from '../../mcp/approvals/service'
import type { NewAuditEntry } from '../../mcp/audit'
import { StorageConstraintError } from './errors'
import {
  AUDIT_RETENTION_MAX_DAYS,
  AUDIT_RETENTION_MIN_DAYS,
  type AgentSettings,
} from './types'

export const APPROVAL_ID_PREFIX = 'AP'
export const SHA256_HEX_LENGTH = 64
export const IDEMPOTENCY_KEY_MAX = 128
export const AUDIT_ARGUMENTS_MAX_BYTES = 4096
export const JOB_RESULT_MAX_BYTES = 16384

// The idempotency row ages live here, not in `mcp/idempotency.ts`, so the
// storage layer has no runtime import of MCP modules: those reach the CLI
// runner, which sample mode must never load (Req 5.2). `mcp/idempotency.ts`
// re-exports them.
/** A key is kept for 24 h; an older row counts as absent (R18). */
export const IDEMPOTENCY_TTL_MS = 24 * 3_600_000
/** A `running` row older than this belongs to a caller that died; it is replaced. */
export const IDEMPOTENCY_STALE_RUNNING_MS = 120_000

/**
 * Final approval statuses, the ones the retention sweep may delete (R23.6).
 * `pending` is never purged; `approved` is a short-lived state inside one
 * `approve` call, so it is kept too.
 */
export const TERMINAL_APPROVAL_STATUSES: readonly ApprovalStatus[] = [
  'consumed',
  'rejected',
  'expired',
  'invalidated',
  'canceled',
  'failed_to_start',
]

/** `AP0001`, `AP0002`, ... */
export function approvalId(n: number): string {
  return `${APPROVAL_ID_PREFIX}${String(n).padStart(4, '0')}`
}

export function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

export function invalid(message: string): StorageConstraintError {
  return new StorageConstraintError('agent_value_invalid', message)
}

export function assertHash(value: string, what: string): void {
  if (value.length !== SHA256_HEX_LENGTH) {
    throw invalid(`${what} must be ${SHA256_HEX_LENGTH} characters.`)
  }
}

export function assertAuditEntry(entry: NewAuditEntry): void {
  try {
    JSON.parse(entry.argumentsJson)
  } catch {
    throw invalid('Audit arguments must be valid JSON.')
  }
  if (utf8Bytes(entry.argumentsJson) > AUDIT_ARGUMENTS_MAX_BYTES) {
    throw invalid(`Audit arguments must be at most ${AUDIT_ARGUMENTS_MAX_BYTES} bytes.`)
  }
}

export function assertJobResult(result: AgentJobRecord['result']): void {
  if (result !== null && utf8Bytes(JSON.stringify(result)) > JOB_RESULT_MAX_BYTES) {
    throw invalid(`A job result must be at most ${JOB_RESULT_MAX_BYTES} bytes.`)
  }
}

export function assertRetention(days: unknown): void {
  if (
    typeof days !== 'number' ||
    !Number.isInteger(days) ||
    days < AUDIT_RETENTION_MIN_DAYS ||
    days > AUDIT_RETENTION_MAX_DAYS
  ) {
    throw new StorageConstraintError(
      'audit_retention_range',
      `The retention period must be a whole number of days from ${AUDIT_RETENTION_MIN_DAYS} to ${AUDIT_RETENTION_MAX_DAYS}.`,
    )
  }
}

/** The settings after `patch`, or a throw that leaves `current` as it is. */
export function applySettingsPatch(current: AgentSettings, patch: Partial<AgentSettings>): AgentSettings {
  const next: AgentSettings = { ...current }
  for (const key of ['enabled', 'httpEnabled', 'elicitationApproval'] as const) {
    const value = patch[key]
    if (value === undefined) continue
    if (typeof value !== 'boolean') throw invalid(`${key} must be true or false.`)
    next[key] = value
  }
  if (patch.auditRetentionDays !== undefined) {
    assertRetention(patch.auditRetentionDays)
    next.auditRetentionDays = patch.auditRetentionDays
  }
  return next
}

export function assertIdempotencyKey(key: string): void {
  if (key.length < 1 || key.length > IDEMPOTENCY_KEY_MAX) {
    throw invalid(`An idempotency key must be 1 to ${IDEMPOTENCY_KEY_MAX} characters.`)
  }
}

/** The id bound of an activity cursor: entries with a smaller id come next. */
export function parseAuditCursor(cursor: string | undefined): number {
  if (cursor === undefined) return Number.POSITIVE_INFINITY
  const before = Number(cursor)
  if (!/^\d+$/.test(cursor) || !Number.isSafeInteger(before)) {
    throw invalid('The activity cursor is not valid.')
  }
  return before
}

/** At least one entry per page. */
export function auditPageSize(limit: number): number {
  return Math.max(1, Math.floor(limit))
}

export function pendingOnCreateError(existingId: string): StorageConstraintError {
  return new StorageConstraintError(
    'approval_pending_exists',
    `Approval request ${existingId} is already pending for this binding.`,
  )
}

export function pendingOnTransitionError(): StorageConstraintError {
  return new StorageConstraintError(
    'approval_pending_exists',
    'Another approval request is already pending for this binding.',
  )
}

export function jobExistsError(id: string): StorageConstraintError {
  return new StorageConstraintError('agent_job_exists', `An agent job has the id ${id}.`)
}
