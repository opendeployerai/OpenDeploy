// The org lifecycle namespaces of SqliteStorage (migration 6).
//
// They behave exactly as MemoryOrgLifecycleStore (../memory-org-lifecycle.ts);
// the checks both run before a write are in ../org-lifecycle-rules.ts. Notes:
// - orgOperations.create and update check for another active operation on
//   the target under BEGIN IMMEDIATE, so they can name it. The partial unique
//   index `org_operations_one_active` is the backstop across processes; a
//   conflict on it is StorageConstraintError `org_operation_target_busy` (R12.4).
// - finished_at is set when the status becomes final (R12.7).
// - The migration 6 triggers feed the change feed ('org_operation') on every
//   insert and update of org_operations.
// - The storage clock is read exactly where MemoryOrgLifecycleStore reads it.

import type { SQLInputValue } from 'node:sqlite'
import { StorageNotFoundError } from '../errors'
import {
  assertMode,
  assertNewScratchOrg,
  isActiveStatus,
  nextFinishedAt,
  normalizeNewOperation,
  normalizePatch,
  operationsLimit,
  scratchOrgExistsError,
  targetBusyError,
} from '../org-lifecycle-rules'
import type {
  ManagedScratchOrg,
  OrgLifecycleStorage,
  OrgOperation,
  OrgOperationActor,
  OrgOperationKind,
  OrgOperationStatus,
  OrgSourceMode,
} from '../types'

/** SQLITE_CONSTRAINT_UNIQUE and SQLITE_CONSTRAINT_PRIMARYKEY. */
const UNIQUE_CODES = new Set([2067, 1555])

/** What the store needs from SqliteStorage: its statement cache, transaction, clock, and ids. */
export type SqliteOrgLifecycleDeps = {
  one<T>(sql: string, ...params: SQLInputValue[]): T | null
  all<T>(sql: string, ...params: SQLInputValue[]): T[]
  run(sql: string, ...params: SQLInputValue[]): number
  transaction<T>(fn: () => T): T
  timestamp(): string
  newId(): string
}

type HubRow = { mode: OrgSourceMode; username: string; designated_at: string }

type ScratchRow = {
  id: string
  mode: OrgSourceMode
  username: string
  org_id: string
  alias: string | null
  dev_hub_username: string
  expiration_date: string
  operation_id: string | null
  created_at: string
  deleted_at: string | null
}

type OperationRow = {
  id: string
  mode: OrgSourceMode
  kind: OrgOperationKind
  status: OrgOperationStatus
  target_key: string
  related_keys: string
  target_label: string
  parent_org: string | null
  project_id: string | null
  params_json: string
  job_ref: string | null
  progress_json: string | null
  result_json: string | null
  error_message: string | null
  actor: OrgOperationActor
  owner_id: string | null
  last_polled_at: number | bigint | null
  next_attempt_at: number | bigint | null
  poll_failures: number | bigint
  started_at: string
  finished_at: string | null
}

function isUniqueConflict(error: unknown): boolean {
  return error instanceof Error && UNIQUE_CODES.has((error as { errcode?: number }).errcode ?? -1)
}

function epochOrNull(value: number | bigint | null): number | null {
  return value === null ? null : Number(value)
}

function jsonOrNull(text: string | null): unknown {
  return text === null ? null : (JSON.parse(text) as unknown)
}

function toScratch(row: ScratchRow): ManagedScratchOrg {
  return {
    id: row.id,
    mode: row.mode,
    username: row.username,
    orgId: row.org_id,
    alias: row.alias,
    devHubUsername: row.dev_hub_username,
    expirationDate: row.expiration_date,
    operationId: row.operation_id,
    createdAt: row.created_at,
    deletedAt: row.deleted_at,
  }
}

function toOperation(row: OperationRow): OrgOperation {
  return {
    id: row.id,
    mode: row.mode,
    kind: row.kind,
    status: row.status,
    targetKey: row.target_key,
    relatedKeys: JSON.parse(row.related_keys) as string[],
    targetLabel: row.target_label,
    parentOrg: row.parent_org,
    projectId: row.project_id,
    params: JSON.parse(row.params_json) as Record<string, unknown>,
    jobRef: row.job_ref,
    progress: jsonOrNull(row.progress_json),
    result: jsonOrNull(row.result_json),
    errorMessage: row.error_message,
    actor: row.actor,
    ownerId: row.owner_id,
    lastPolledAt: epochOrNull(row.last_polled_at),
    nextAttemptAt: epochOrNull(row.next_attempt_at),
    pollFailures: Number(row.poll_failures),
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  }
}

function jsonText(value: unknown): string | null {
  return value === null ? null : JSON.stringify(value)
}

const ACTIVE_SQL = `SELECT id FROM org_operations
  WHERE mode = ? AND target_key = ? AND status IN ('pending', 'running') AND id <> ? LIMIT 1`

export class SqliteOrgLifecycleStore {
  constructor(private readonly db: SqliteOrgLifecycleDeps) {}

  private operationRow(id: string): OperationRow | null {
    return this.db.one<OperationRow>('SELECT * FROM org_operations WHERE id = ?', id)
  }

  private activeId(mode: OrgSourceMode, targetKey: string, exceptId: string): string | null {
    return this.db.one<{ id: string }>(ACTIVE_SQL, mode, targetKey, exceptId)?.id ?? null
  }

  /** Runs a write; a conflict on `org_operations_one_active` becomes `org_operation_target_busy`. */
  private guardBusy<T>(mode: OrgSourceMode, targetKey: string, exceptId: string, write: () => T): T {
    try {
      return write()
    } catch (error) {
      if (!isUniqueConflict(error)) throw error
      throw targetBusyError(targetKey, this.activeId(mode, targetKey, exceptId))
    }
  }

  readonly devHubs: OrgLifecycleStorage['devHubs'] = {
    get: async (mode) => {
      const row = this.db.one<HubRow>('SELECT * FROM dev_hubs WHERE mode = ?', mode)
      return row ? { username: row.username, designatedAt: row.designated_at } : null
    },

    set: async (mode, username) => {
      assertMode(mode)
      this.db.run(
        `INSERT INTO dev_hubs (mode, username, designated_at) VALUES (?, ?, ?)
           ON CONFLICT (mode) DO UPDATE SET
             username = excluded.username,
             designated_at = excluded.designated_at`,
        mode,
        username,
        this.db.timestamp(),
      )
    },

    clear: async (mode) => {
      this.db.run('DELETE FROM dev_hubs WHERE mode = ?', mode)
    },
  }

  readonly managedScratchOrgs: OrgLifecycleStorage['managedScratchOrgs'] = {
    list: async (mode) =>
      this.db
        .all<ScratchRow>(
          'SELECT * FROM managed_scratch_orgs WHERE mode = ? ORDER BY created_at DESC, id DESC',
          mode,
        )
        .map(toScratch),

    create: async (input) => {
      assertNewScratchOrg(input)
      return this.db.transaction(() => {
        if (input.operationId !== null && !this.operationRow(input.operationId)) {
          throw new StorageNotFoundError('org_operation', input.operationId)
        }
        if (
          this.db.one(
            'SELECT 1 AS found FROM managed_scratch_orgs WHERE mode = ? AND username = ?',
            input.mode,
            input.username,
          )
        ) {
          throw scratchOrgExistsError(input.username)
        }
        const id = this.db.newId()
        try {
          this.db.run(
            `INSERT INTO managed_scratch_orgs
               (id, mode, username, org_id, alias, dev_hub_username, expiration_date, operation_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            id,
            input.mode,
            input.username,
            input.orgId,
            input.alias,
            input.devHubUsername,
            input.expirationDate,
            input.operationId,
            this.db.timestamp(),
          )
        } catch (error) {
          if (isUniqueConflict(error)) throw scratchOrgExistsError(input.username)
          throw error
        }
        return toScratch(this.db.one<ScratchRow>('SELECT * FROM managed_scratch_orgs WHERE id = ?', id)!)
      })
    },

    markDeleted: async (mode, username, at) => {
      this.db.run(
        'UPDATE managed_scratch_orgs SET deleted_at = ? WHERE mode = ? AND username = ? AND deleted_at IS NULL',
        at,
        mode,
        username,
      )
    },
  }

  readonly orgOperations: OrgLifecycleStorage['orgOperations'] = {
    create: async (input) => {
      const values = normalizeNewOperation(input)
      return this.db.transaction(() => {
        if (isActiveStatus(values.status)) {
          const active = this.activeId(values.mode, values.targetKey, '')
          if (active) throw targetBusyError(values.targetKey, active)
        }
        const id = this.db.newId()
        const startedAt = this.db.timestamp()
        this.guardBusy(values.mode, values.targetKey, id, () =>
          this.db.run(
            `INSERT INTO org_operations
               (id, mode, kind, status, target_key, related_keys, target_label, parent_org, project_id,
                params_json, job_ref, actor, owner_id, started_at, finished_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            id,
            values.mode,
            values.kind,
            values.status,
            values.targetKey,
            JSON.stringify(values.relatedKeys),
            values.targetLabel,
            values.parentOrg,
            values.projectId,
            JSON.stringify(values.params),
            values.jobRef,
            values.actor,
            values.ownerId,
            startedAt,
            isActiveStatus(values.status) ? null : startedAt,
          ),
        )
        return toOperation(this.operationRow(id)!)
      })
    },

    get: async (id) => {
      const row = this.operationRow(id)
      return row ? toOperation(row) : null
    },

    list: async (mode, limit) => {
      const max = operationsLimit(limit)
      return this.db
        .all<OperationRow>(
          'SELECT * FROM org_operations WHERE mode = ? ORDER BY started_at DESC, id DESC LIMIT ?',
          mode,
          max ?? -1,
        )
        .map(toOperation)
    },

    listActive: async (mode) =>
      (mode === undefined
        ? this.db.all<OperationRow>(
            `SELECT * FROM org_operations WHERE status IN ('pending', 'running')
               ORDER BY started_at DESC, id DESC`,
          )
        : this.db.all<OperationRow>(
            `SELECT * FROM org_operations WHERE mode = ? AND status IN ('pending', 'running')
               ORDER BY started_at DESC, id DESC`,
            mode,
          )
      ).map(toOperation),

    update: async (id, patch) => {
      const changes = normalizePatch(patch)
      return this.db.transaction(() => {
        const row = this.operationRow(id)
        if (!row) throw new StorageNotFoundError('org_operation', id)
        const current = toOperation(row)
        const status = changes.status ?? current.status
        if (isActiveStatus(status) && !isActiveStatus(current.status)) {
          const active = this.activeId(current.mode, current.targetKey, id)
          if (active) throw targetBusyError(current.targetKey, active)
        }
        const next: OrgOperation = {
          ...current,
          ...changes,
          status,
          finishedAt: nextFinishedAt(current, status, () => this.db.timestamp()),
        }
        this.guardBusy(current.mode, current.targetKey, id, () =>
          this.db.run(
            `UPDATE org_operations SET
               status = ?, job_ref = ?, progress_json = ?, result_json = ?, error_message = ?,
               owner_id = ?, last_polled_at = ?, next_attempt_at = ?, poll_failures = ?,
               params_json = ?, finished_at = ?
             WHERE id = ?`,
            next.status,
            next.jobRef,
            jsonText(next.progress),
            jsonText(next.result),
            next.errorMessage,
            next.ownerId,
            next.lastPolledAt,
            next.nextAttemptAt,
            next.pollFailures,
            JSON.stringify(next.params),
            next.finishedAt,
            id,
          ),
        )
        return toOperation(this.operationRow(id)!)
      })
    },
  }
}
