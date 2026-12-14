// The org history tracking namespaces of SqliteStorage (migration 5).
//
// They behave exactly as MemoryTrackingStore (../memory-tracking.ts); the
// checks both run before a write are in ../tracking-rules.ts. Notes:
// - orgSyncs.start checks for a running Sync and inserts under BEGIN
//   IMMEDIATE. The partial unique index `org_syncs_one_active` is the
//   backstop across processes; a conflict on it is reported as
//   StorageConstraintError `sync_running`, as MemoryStorage does (R9.7).
// - orgSyncs.finish is a compare-and-set from `running`, and applies the
//   tracked component and Sync_Point changes in the same transaction.
// - The storage clock is read exactly where MemoryTrackingStore reads it.

import type { SQLInputValue } from 'node:sqlite'
import {
  assertComponent,
  assertInterval,
  assertKind,
  assertOutcome,
  assertSelection,
  environmentUnknownError,
  recentLimit,
  syncRunningError,
} from '../tracking-rules'
import type {
  OrgSync,
  OrgSyncKind,
  OrgSyncStatus,
  StoredSyncPoint,
  TrackedComponent,
  TrackingSelection,
  TrackingSettings,
  TrackingStorage,
} from '../types'

/** SQLITE_CONSTRAINT_UNIQUE and SQLITE_CONSTRAINT_PRIMARYKEY. */
const UNIQUE_CODES = new Set([2067, 1555])

/** What the store needs from SqliteStorage: its statement cache, transaction, clock, and ids. */
export type SqliteTrackingDeps = {
  one<T>(sql: string, ...params: SQLInputValue[]): T | null
  all<T>(sql: string, ...params: SQLInputValue[]): T[]
  run(sql: string, ...params: SQLInputValue[]): number
  transaction<T>(fn: () => T): T
  timestamp(): string
  newId(): string
}

type SettingsRow = {
  env_id: string
  enabled: number
  interval_minutes: number
  selection_json: string
  last_check_at: string | null
  updated_at: string
}

type PointRow = { env_id: string; audit_at: string | null; audit_id: string | null; synced_at: string }

type ComponentRow = {
  env_id: string
  change_id: string
  last_modified: string
  paths_json: string
  last_commit: string
}

type SyncRow = {
  id: string
  env_id: string
  kind: OrgSyncKind
  status: OrgSyncStatus
  changed_count: number
  deleted_count: number
  unmapped_sections_json: string
  commit_sha: string | null
  error_message: string | null
  owner_id: string | null
  started_at: string
  finished_at: string | null
}

function isUniqueConflict(error: unknown): boolean {
  return error instanceof Error && UNIQUE_CODES.has((error as { errcode?: number }).errcode ?? -1)
}

function toSettings(row: SettingsRow): TrackingSettings {
  const selection = JSON.parse(row.selection_json) as TrackingSelection
  return {
    envId: row.env_id,
    enabled: Number(row.enabled) === 1,
    intervalMinutes: Number(row.interval_minutes),
    selection: { all: selection.all, types: selection.types, components: selection.components },
    lastCheckAt: row.last_check_at,
    updatedAt: row.updated_at,
  }
}

function toPoint(row: PointRow): StoredSyncPoint {
  return { envId: row.env_id, auditAt: row.audit_at, auditId: row.audit_id, syncedAt: row.synced_at }
}

function toComponent(row: ComponentRow): TrackedComponent {
  return {
    envId: row.env_id,
    changeId: row.change_id,
    lastModified: row.last_modified,
    paths: JSON.parse(row.paths_json) as string[],
    lastCommit: row.last_commit,
  }
}

function toSync(row: SyncRow): OrgSync {
  return {
    id: row.id,
    envId: row.env_id,
    kind: row.kind,
    status: row.status,
    changedCount: Number(row.changed_count),
    deletedCount: Number(row.deleted_count),
    unmappedSections: JSON.parse(row.unmapped_sections_json) as string[],
    commitSha: row.commit_sha,
    errorMessage: row.error_message,
    ownerId: row.owner_id,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  }
}

const UPSERT_COMPONENT_SQL = `INSERT INTO tracked_components (env_id, change_id, last_modified, paths_json, last_commit)
  VALUES (?, ?, ?, ?, ?)
  ON CONFLICT (env_id, change_id) DO UPDATE SET
    last_modified = excluded.last_modified,
    paths_json = excluded.paths_json,
    last_commit = excluded.last_commit`

const UPSERT_POINT_SQL = `INSERT INTO tracking_sync_points (env_id, audit_at, audit_id, synced_at)
  VALUES (?, ?, ?, ?)
  ON CONFLICT (env_id) DO UPDATE SET
    audit_at = excluded.audit_at,
    audit_id = excluded.audit_id,
    synced_at = excluded.synced_at`

const RUNNING_SQL = "SELECT * FROM org_syncs WHERE env_id = ? AND status = 'running' LIMIT 1"

export class SqliteTrackingStore {
  constructor(private readonly db: SqliteTrackingDeps) {}

  private assertEnvironment(envId: string): void {
    if (!this.db.one('SELECT 1 AS found FROM environments WHERE id = ?', envId)) {
      throw environmentUnknownError(envId)
    }
  }

  private syncRow(id: string): SyncRow | null {
    return this.db.one<SyncRow>('SELECT * FROM org_syncs WHERE id = ?', id)
  }

  private writeComponent(component: TrackedComponent): void {
    this.db.run(
      UPSERT_COMPONENT_SQL,
      component.envId,
      component.changeId,
      component.lastModified,
      JSON.stringify(component.paths),
      component.lastCommit,
    )
  }

  readonly trackingSettings: TrackingStorage['trackingSettings'] = {
    get: async (envId) => {
      const row = this.db.one<SettingsRow>('SELECT * FROM tracking_settings WHERE env_id = ?', envId)
      return row ? toSettings(row) : null
    },

    list: async () =>
      this.db
        .all<SettingsRow>('SELECT * FROM tracking_settings ORDER BY env_id')
        .map(toSettings),

    save: async (input) => {
      const selection = assertSelection(input.selection)
      assertInterval(input.intervalMinutes)
      return this.db.transaction(() => {
        this.assertEnvironment(input.envId)
        this.db.run(
          `INSERT INTO tracking_settings (env_id, enabled, interval_minutes, selection_json, last_check_at, updated_at)
             VALUES (?, ?, ?, ?, NULL, ?)
             ON CONFLICT (env_id) DO UPDATE SET
               enabled = excluded.enabled,
               interval_minutes = excluded.interval_minutes,
               selection_json = excluded.selection_json,
               updated_at = excluded.updated_at`,
          input.envId,
          input.enabled === true ? 1 : 0,
          input.intervalMinutes,
          JSON.stringify(selection),
          this.db.timestamp(),
        )
        return toSettings(
          this.db.one<SettingsRow>('SELECT * FROM tracking_settings WHERE env_id = ?', input.envId)!,
        )
      })
    },

    setLastCheck: async (envId, at) => {
      this.db.run('UPDATE tracking_settings SET last_check_at = ? WHERE env_id = ?', at, envId)
    },
  }

  readonly trackingSyncPoints: TrackingStorage['trackingSyncPoints'] = {
    get: async (envId) => {
      const row = this.db.one<PointRow>('SELECT * FROM tracking_sync_points WHERE env_id = ?', envId)
      return row ? toPoint(row) : null
    },

    save: async (point) =>
      this.db.transaction(() => {
        this.assertEnvironment(point.envId)
        this.db.run(UPSERT_POINT_SQL, point.envId, point.auditAt, point.auditId, point.syncedAt)
      }),
  }

  readonly trackedComponents: TrackingStorage['trackedComponents'] = {
    list: async (envId) =>
      this.db
        .all<ComponentRow>('SELECT * FROM tracked_components WHERE env_id = ? ORDER BY change_id', envId)
        .map(toComponent),

    get: async (envId, changeId) => {
      const row = this.db.one<ComponentRow>(
        'SELECT * FROM tracked_components WHERE env_id = ? AND change_id = ?',
        envId,
        changeId,
      )
      return row ? toComponent(row) : null
    },

    upsert: async (component) => {
      assertComponent(component)
      this.db.transaction(() => {
        this.assertEnvironment(component.envId)
        this.writeComponent(component)
      })
    },

    remove: async (envId, changeId) => {
      this.db.run('DELETE FROM tracked_components WHERE env_id = ? AND change_id = ?', envId, changeId)
    },
  }

  readonly orgSyncs: TrackingStorage['orgSyncs'] = {
    start: async (input) => {
      assertKind(input.kind)
      return this.db.transaction(() => {
        this.assertEnvironment(input.envId)
        const running = this.db.one<SyncRow>(RUNNING_SQL, input.envId)
        if (running) throw syncRunningError({ id: running.id, envId: running.env_id })
        const id = this.db.newId()
        try {
          this.db.run(
            `INSERT INTO org_syncs (id, env_id, kind, status, owner_id, started_at)
               VALUES (?, ?, ?, 'running', ?, ?)`,
            id,
            input.envId,
            input.kind,
            input.ownerId,
            this.db.timestamp(),
          )
        } catch (error) {
          if (!isUniqueConflict(error)) throw error
          const other = this.db.one<SyncRow>(RUNNING_SQL, input.envId)
          throw syncRunningError({ id: other?.id ?? 'unknown', envId: input.envId })
        }
        return toSync(this.syncRow(id)!)
      })
    },

    finish: async (id, outcome, commit) => {
      assertOutcome(outcome, commit)
      return this.db.transaction(() => {
        const row = this.syncRow(id)
        if (!row || row.status !== 'running') return null
        const envId = row.env_id
        this.db.run(
          `UPDATE org_syncs SET
             status = ?, changed_count = ?, deleted_count = ?, unmapped_sections_json = ?,
             commit_sha = ?, error_message = ?, finished_at = ?
           WHERE id = ? AND status = 'running'`,
          outcome.status,
          outcome.changedCount,
          outcome.deletedCount,
          JSON.stringify(outcome.unmappedSections),
          outcome.commitSha,
          outcome.errorMessage,
          this.db.timestamp(),
          id,
        )
        if (commit) {
          for (const component of commit.upsert) this.writeComponent({ ...component, envId })
          for (const changeId of commit.remove) {
            this.db.run(
              'DELETE FROM tracked_components WHERE env_id = ? AND change_id = ?',
              envId,
              changeId,
            )
          }
          if (commit.syncPoint) {
            const p = commit.syncPoint
            this.db.run(UPSERT_POINT_SQL, envId, p.auditAt, p.auditId, p.syncedAt)
          }
        }
        return toSync(this.syncRow(id)!)
      })
    },

    get: async (id) => {
      const row = this.syncRow(id)
      return row ? toSync(row) : null
    },

    running: async (envId) => {
      const row = this.db.one<SyncRow>(RUNNING_SQL, envId)
      return row ? toSync(row) : null
    },

    listRecent: async (envId, limit) =>
      this.db
        .all<SyncRow>(
          'SELECT * FROM org_syncs WHERE env_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?',
          envId,
          recentLimit(limit),
        )
        .map(toSync),

    listRunning: async () =>
      this.db
        .all<SyncRow>("SELECT * FROM org_syncs WHERE status = 'running' ORDER BY started_at, rowid")
        .map(toSync),
  }

  readonly trackingHistory: TrackingStorage['trackingHistory'] = {
    deleteAllForEnv: async (envId) =>
      this.db.transaction(() => {
        const running = this.db.one<SyncRow>(RUNNING_SQL, envId)
        if (running) throw syncRunningError({ id: running.id, envId })
        this.db.run('DELETE FROM tracking_sync_points WHERE env_id = ?', envId)
        this.db.run('DELETE FROM tracked_components WHERE env_id = ?', envId)
        this.db.run('DELETE FROM org_syncs WHERE env_id = ?', envId)
      }),
  }
}
