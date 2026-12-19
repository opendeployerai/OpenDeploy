// The org detail namespace of SqliteStorage (migration 8, org-metadata-cache).
//
// It behaves exactly as MemoryOrgDetailStore (../memory-org-details.ts). Notes:
// - `takeLease` is one INSERT … ON CONFLICT DO UPDATE … WHERE, so two
//   processes racing for the same key cannot both take the lease (R1.5).
// - A lease on a key with no Stored_Copy is kept in a lease-only row whose
//   `read_at` is '' (LEASE_ONLY_READ_AT) and payload is JSON null, because
//   `payload` and `read_at` are NOT NULL. `get`, `markStale`, and
//   `deleteScopesNotIn` skip those rows, `put` replaces them, and
//   `releaseLease` deletes them.
// - `releaseLease` never touches `payload` or `read_at` of a Stored_Copy (R1.3)
//   and stores the error message through `redact()`.
// - All times are passed in by the service; the store reads no clock.

import type { SQLInputValue } from 'node:sqlite'
import { redact } from '../../salesforce/redact'
import type {
  OrgDetailError,
  OrgDetailKind,
  OrgDetailPut,
  OrgDetailRow,
  OrgDetailStore,
  OrgSourceMode,
} from '../types'

/** `read_at` of a row that only holds a lease for a key with no Stored_Copy. */
export const LEASE_ONLY_READ_AT = ''

/** What the store needs from SqliteStorage: its statement cache. */
export type SqliteOrgDetailDeps = {
  one<T>(sql: string, ...params: SQLInputValue[]): T | null
  run(sql: string, ...params: SQLInputValue[]): number
}

type Row = {
  mode: OrgSourceMode
  kind: OrgDetailKind
  scope: string
  key: string
  payload: string
  read_at: string
  stale_at: string | null
  refreshing_until: string | null
  last_error_at: string | null
  last_error_kind: string | null
  last_error_message: string | null
}

function toRow(row: Row): OrgDetailRow {
  return {
    mode: row.mode,
    kind: row.kind,
    scope: row.scope,
    key: row.key,
    payload: row.payload,
    readAt: row.read_at,
    staleAt: row.stale_at,
    refreshingUntil: row.refreshing_until,
    lastErrorAt: row.last_error_at,
    lastErrorKind: row.last_error_kind,
    lastErrorMessage: row.last_error_message,
  }
}

const PK = 'mode = ? AND kind = ? AND scope = ? AND key = ?'

export class SqliteOrgDetailStore {
  constructor(private readonly db: SqliteOrgDetailDeps) {}

  readonly orgDetails: OrgDetailStore = {
    get: async (mode, kind, scope, key) => {
      const row = this.db.one<Row>(
        `SELECT * FROM org_details WHERE ${PK} AND read_at <> ?`,
        mode,
        kind,
        scope,
        key,
        LEASE_ONLY_READ_AT,
      )
      return row ? toRow(row) : null
    },

    put: async (row: OrgDetailPut) => {
      this.db.run(
        `INSERT OR REPLACE INTO org_details
           (mode, kind, scope, key, payload, read_at, stale_at,
            refreshing_until, last_error_at, last_error_kind, last_error_message)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL)`,
        row.mode,
        row.kind,
        row.scope,
        row.key,
        row.payload,
        row.readAt,
        row.staleAt,
      )
    },

    takeLease: async (mode, kind, scope, key, until, now) => {
      const changed = this.db.run(
        `INSERT INTO org_details (mode, kind, scope, key, payload, read_at, refreshing_until)
         VALUES (?, ?, ?, ?, 'null', ?, ?)
         ON CONFLICT (mode, kind, scope, key) DO UPDATE
           SET refreshing_until = excluded.refreshing_until
           WHERE org_details.refreshing_until IS NULL OR org_details.refreshing_until < ?`,
        mode,
        kind,
        scope,
        key,
        LEASE_ONLY_READ_AT,
        until,
        now,
      )
      return changed > 0
    },

    releaseLease: async (mode, kind, scope, key, error?: OrgDetailError) => {
      this.db.run(`DELETE FROM org_details WHERE ${PK} AND read_at = ?`, mode, kind, scope, key, LEASE_ONLY_READ_AT)
      if (error) {
        this.db.run(
          `UPDATE org_details
             SET refreshing_until = NULL, last_error_at = ?, last_error_kind = ?, last_error_message = ?
           WHERE ${PK}`,
          error.at,
          error.kind,
          redact(error.message),
          mode,
          kind,
          scope,
          key,
        )
      } else {
        this.db.run(`UPDATE org_details SET refreshing_until = NULL WHERE ${PK}`, mode, kind, scope, key)
      }
    },

    markStale: async (mode, kind, scope, key, at) => {
      if (key === null) {
        return this.db.run(
          `UPDATE org_details SET stale_at = ?
           WHERE mode = ? AND kind = ? AND scope = ? AND read_at <> ?`,
          at,
          mode,
          kind,
          scope,
          LEASE_ONLY_READ_AT,
        )
      }
      return this.db.run(
        `UPDATE org_details SET stale_at = ? WHERE ${PK} AND read_at <> ?`,
        at,
        mode,
        kind,
        scope,
        key,
        LEASE_ONLY_READ_AT,
      )
    },

    deleteScopesNotIn: async (mode, usernames) => {
      return this.db.run(
        `DELETE FROM org_details
         WHERE mode = ? AND scope <> '' AND read_at <> ?
           AND scope NOT IN (SELECT value FROM json_each(?))`,
        mode,
        LEASE_ONLY_READ_AT,
        JSON.stringify(usernames),
      )
    },
  }
}
