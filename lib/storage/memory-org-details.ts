// The org detail namespace of MemoryStorage (migration 8, org-metadata-cache).
//
// It behaves exactly as SqliteOrgDetailStore (./sqlite/org-details.ts). A
// lease on a key with no Stored_Copy is kept apart from the rows, as the
// SQLite store keeps it in a lease-only row that `get`, `markStale`, and
// `deleteScopesNotIn` skip. Every value going in or out is copied.

import { redact } from '../salesforce/redact'
import type { OrgDetailKind, OrgDetailRow, OrgDetailStore, OrgSourceMode } from './types'

/** Composite key; NUL cannot appear in a mode, kind, username, or object name. */
function detailKey(mode: OrgSourceMode, kind: OrgDetailKind, scope: string, key: string): string {
  return [mode, kind, scope, key].join('\u0000')
}

function isFree(lease: string | null | undefined, now: string): boolean {
  return lease === null || lease === undefined || lease < now
}

export class MemoryOrgDetailStore {
  private readonly rows = new Map<string, OrgDetailRow>()
  /** Leases on keys that have no Stored_Copy. */
  private readonly leaseOnly = new Map<string, string>()

  readonly orgDetails: OrgDetailStore = {
    get: async (mode, kind, scope, key) => {
      const row = this.rows.get(detailKey(mode, kind, scope, key))
      return row ? { ...row } : null
    },

    put: async (row) => {
      const id = detailKey(row.mode, row.kind, row.scope, row.key)
      this.leaseOnly.delete(id)
      this.rows.set(id, {
        mode: row.mode,
        kind: row.kind,
        scope: row.scope,
        key: row.key,
        payload: row.payload,
        readAt: row.readAt,
        staleAt: row.staleAt,
        refreshingUntil: null,
        lastErrorAt: null,
        lastErrorKind: null,
        lastErrorMessage: null,
      })
    },

    takeLease: async (mode, kind, scope, key, until, now) => {
      const id = detailKey(mode, kind, scope, key)
      const row = this.rows.get(id)
      if (row) {
        if (!isFree(row.refreshingUntil, now)) return false
        row.refreshingUntil = until
        return true
      }
      if (!isFree(this.leaseOnly.get(id), now)) return false
      this.leaseOnly.set(id, until)
      return true
    },

    releaseLease: async (mode, kind, scope, key, error) => {
      const id = detailKey(mode, kind, scope, key)
      this.leaseOnly.delete(id)
      const row = this.rows.get(id)
      if (!row) return
      row.refreshingUntil = null
      if (error) {
        row.lastErrorAt = error.at
        row.lastErrorKind = error.kind
        row.lastErrorMessage = redact(error.message)
      }
    },

    markStale: async (mode, kind, scope, key, at) => {
      let changed = 0
      for (const row of this.rows.values()) {
        if (row.mode !== mode || row.kind !== kind || row.scope !== scope) continue
        if (key !== null && row.key !== key) continue
        row.staleAt = at
        changed++
      }
      return changed
    },

    deleteScopesNotIn: async (mode, usernames) => {
      const keep = new Set(usernames)
      let deleted = 0
      for (const [id, row] of this.rows) {
        if (row.mode !== mode || row.scope === '' || keep.has(row.scope)) continue
        this.rows.delete(id)
        deleted++
      }
      return deleted
    },
  }
}
