// The org lifecycle namespaces of MemoryStorage (migration 6).
//
// They behave exactly as SqliteOrgLifecycleStore (./sqlite/org-lifecycle.ts);
// the checks both run before a write are in ./org-lifecycle-rules.ts.
// - One Designated_Dev_Hub per mode (R15.3); clearing it leaves the
//   Managed_Scratch_Orgs alone (R3.6).
// - At most one pending or running Org_Operation per (mode, targetKey), on
//   create and on update, as the `org_operations_one_active` index enforces
//   (R12.4). A conflict is StorageConstraintError `org_operation_target_busy`.
// - finishedAt is set when the status becomes final (R12.7).
// - Every Org_Operation insert and update feeds the change feed under
//   'org_operation', as the migration 6 triggers do.
// Every read returns copies, so callers cannot change stored rows.

import { StorageNotFoundError } from './errors'
import {
  assertMode,
  assertNewScratchOrg,
  compareCodeUnits,
  isActiveStatus,
  nextFinishedAt,
  normalizeNewOperation,
  normalizePatch,
  operationsLimit,
  scratchOrgExistsError,
  targetBusyError,
} from './org-lifecycle-rules'
import type {
  DevHubDesignation,
  ManagedScratchOrg,
  OrgLifecycleStorage,
  OrgOperation,
  OrgSourceMode,
} from './types'

function copy<T>(value: T): T {
  return structuredClone(value)
}

/** startedAt descending, ties by id descending (R12.3). */
function newestFirst(a: OrgOperation, b: OrgOperation): number {
  return compareCodeUnits(b.startedAt, a.startedAt) || compareCodeUnits(b.id, a.id)
}

export class MemoryOrgLifecycleStore {
  private readonly hubRows = new Map<OrgSourceMode, DevHubDesignation>()
  private readonly scratchRows = new Map<string, ManagedScratchOrg>()
  private readonly operationRows = new Map<string, OrgOperation>()

  /**
   * `timestamp` gives the ISO-8601 time of a write; `newId` the id of a new
   * row; `touchFeed` records one change feed write for an Org_Operation id.
   */
  constructor(
    private readonly timestamp: () => string,
    private readonly newId: () => string,
    private readonly touchFeed: (operationId: string) => void,
  ) {}

  private activeFor(mode: OrgSourceMode, targetKey: string, exceptId: string | null): OrgOperation | null {
    for (const op of this.operationRows.values()) {
      if (op.id !== exceptId && op.mode === mode && op.targetKey === targetKey && isActiveStatus(op.status)) {
        return op
      }
    }
    return null
  }

  readonly devHubs: OrgLifecycleStorage['devHubs'] = {
    get: async (mode) => {
      const row = this.hubRows.get(mode)
      return row ? { ...row } : null
    },

    set: async (mode, username) => {
      assertMode(mode)
      this.hubRows.set(mode, { username, designatedAt: this.timestamp() })
    },

    clear: async (mode) => {
      this.hubRows.delete(mode)
    },
  }

  readonly managedScratchOrgs: OrgLifecycleStorage['managedScratchOrgs'] = {
    list: async (mode) =>
      [...this.scratchRows.values()]
        .filter((row) => row.mode === mode)
        .sort((a, b) => compareCodeUnits(b.createdAt, a.createdAt) || compareCodeUnits(b.id, a.id))
        .map(copy),

    create: async (input) => {
      assertNewScratchOrg(input)
      if (input.operationId !== null && !this.operationRows.has(input.operationId)) {
        throw new StorageNotFoundError('org_operation', input.operationId)
      }
      for (const row of this.scratchRows.values()) {
        if (row.mode === input.mode && row.username === input.username) {
          throw scratchOrgExistsError(input.username)
        }
      }
      const row: ManagedScratchOrg = {
        id: this.newId(),
        mode: input.mode,
        username: input.username,
        orgId: input.orgId,
        alias: input.alias,
        devHubUsername: input.devHubUsername,
        expirationDate: input.expirationDate,
        operationId: input.operationId,
        createdAt: this.timestamp(),
        deletedAt: null,
      }
      this.scratchRows.set(row.id, row)
      return copy(row)
    },

    markDeleted: async (mode, username, at) => {
      for (const [id, row] of this.scratchRows) {
        if (row.mode === mode && row.username === username && row.deletedAt === null) {
          this.scratchRows.set(id, { ...row, deletedAt: at })
        }
      }
    },
  }

  readonly orgOperations: OrgLifecycleStorage['orgOperations'] = {
    create: async (input) => {
      const values = normalizeNewOperation(input)
      if (isActiveStatus(values.status)) {
        const active = this.activeFor(values.mode, values.targetKey, null)
        if (active) throw targetBusyError(values.targetKey, active.id)
      }
      const startedAt = this.timestamp()
      const op: OrgOperation = {
        id: this.newId(),
        ...values,
        progress: null,
        result: null,
        errorMessage: null,
        lastPolledAt: null,
        nextAttemptAt: null,
        pollFailures: 0,
        startedAt,
        finishedAt: isActiveStatus(values.status) ? null : startedAt,
      }
      this.operationRows.set(op.id, op)
      this.touchFeed(op.id)
      return copy(op)
    },

    get: async (id) => {
      const op = this.operationRows.get(id)
      return op ? copy(op) : null
    },

    list: async (mode, limit) => {
      const rows = [...this.operationRows.values()].filter((op) => op.mode === mode).sort(newestFirst)
      const max = operationsLimit(limit)
      return (max === null ? rows : rows.slice(0, max)).map(copy)
    },

    listActive: async (mode) =>
      [...this.operationRows.values()]
        .filter((op) => isActiveStatus(op.status) && (mode === undefined || op.mode === mode))
        .sort(newestFirst)
        .map(copy),

    update: async (id, patch) => {
      const changes = normalizePatch(patch)
      const current = this.operationRows.get(id)
      if (!current) throw new StorageNotFoundError('org_operation', id)
      const status = changes.status ?? current.status
      if (isActiveStatus(status) && !isActiveStatus(current.status)) {
        const active = this.activeFor(current.mode, current.targetKey, id)
        if (active) throw targetBusyError(current.targetKey, active.id)
      }
      const next: OrgOperation = {
        ...current,
        ...changes,
        status,
        finishedAt: nextFinishedAt(current, status, this.timestamp),
      }
      this.operationRows.set(id, next)
      this.touchFeed(id)
      return copy(next)
    },
  }
}
