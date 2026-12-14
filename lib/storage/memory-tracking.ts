// The org history tracking namespaces of MemoryStorage (migration 5).
//
// They behave exactly as SqliteTrackingStore (./sqlite/tracking.ts); the
// checks both run before a write are in ./tracking-rules.ts. As in SQLite's
// `org_syncs_one_active` index, an Environment has at most one running Sync
// (R9.7). Every read returns copies, so callers cannot change stored rows.

import {
  assertComponent,
  assertInterval,
  assertKind,
  assertOutcome,
  assertSelection,
  compareCodeUnits,
  environmentUnknownError,
  recentLimit,
  syncRunningError,
} from './tracking-rules'
import type {
  OrgSync,
  StoredSyncPoint,
  TrackedComponent,
  TrackingSettings,
  TrackingStorage,
} from './types'

function copySettings(row: TrackingSettings): TrackingSettings {
  return {
    ...row,
    selection: {
      all: row.selection.all,
      types: [...row.selection.types],
      components: [...row.selection.components],
    },
  }
}

function copyComponent(row: TrackedComponent): TrackedComponent {
  return { ...row, paths: [...row.paths] }
}

function copySync(row: OrgSync): OrgSync {
  return { ...row, unmappedSections: [...row.unmappedSections] }
}

export class MemoryTrackingStore {
  private seq = 0
  private readonly settingsRows = new Map<string, TrackingSettings>()
  private readonly pointRows = new Map<string, StoredSyncPoint>()
  /** Keyed by env id, then change id. */
  private readonly componentRows = new Map<string, Map<string, TrackedComponent>>()
  private readonly syncRows = new Map<string, { seq: number; value: OrgSync }>()

  /**
   * `timestamp` gives the ISO-8601 time for rows whose time the caller does
   * not pass; `newId` the id of a new Sync; `environmentExists` whether an
   * Environment row exists (removed ones count), as the foreign keys check.
   */
  constructor(
    private readonly timestamp: () => string,
    private readonly newId: () => string,
    private readonly environmentExists: (envId: string) => boolean,
  ) {}

  private assertEnvironment(envId: string): void {
    if (!this.environmentExists(envId)) throw environmentUnknownError(envId)
  }

  private runningRow(envId: string): OrgSync | null {
    for (const { value } of this.syncRows.values()) {
      if (value.envId === envId && value.status === 'running') return value
    }
    return null
  }

  private syncsWhere(filter: (sync: OrgSync) => boolean): { seq: number; value: OrgSync }[] {
    return [...this.syncRows.values()].filter((row) => filter(row.value))
  }

  private writeComponent(component: TrackedComponent): void {
    let rows = this.componentRows.get(component.envId)
    if (!rows) {
      rows = new Map()
      this.componentRows.set(component.envId, rows)
    }
    rows.set(component.changeId, copyComponent(component))
  }

  readonly trackingSettings: TrackingStorage['trackingSettings'] = {
    get: async (envId) => {
      const row = this.settingsRows.get(envId)
      return row ? copySettings(row) : null
    },

    list: async () =>
      [...this.settingsRows.values()]
        .sort((a, b) => compareCodeUnits(a.envId, b.envId))
        .map(copySettings),

    save: async (input) => {
      const selection = assertSelection(input.selection)
      assertInterval(input.intervalMinutes)
      this.assertEnvironment(input.envId)
      const row: TrackingSettings = {
        envId: input.envId,
        enabled: input.enabled === true,
        intervalMinutes: input.intervalMinutes,
        selection,
        lastCheckAt: this.settingsRows.get(input.envId)?.lastCheckAt ?? null,
        updatedAt: this.timestamp(),
      }
      this.settingsRows.set(input.envId, row)
      return copySettings(row)
    },

    setLastCheck: async (envId, at) => {
      const row = this.settingsRows.get(envId)
      if (row) this.settingsRows.set(envId, { ...row, lastCheckAt: at })
    },
  }

  readonly trackingSyncPoints: TrackingStorage['trackingSyncPoints'] = {
    get: async (envId) => {
      const row = this.pointRows.get(envId)
      return row ? { ...row } : null
    },

    save: async (point) => {
      this.assertEnvironment(point.envId)
      this.pointRows.set(point.envId, {
        envId: point.envId,
        auditAt: point.auditAt,
        auditId: point.auditId,
        syncedAt: point.syncedAt,
      })
    },
  }

  readonly trackedComponents: TrackingStorage['trackedComponents'] = {
    list: async (envId) =>
      [...(this.componentRows.get(envId)?.values() ?? [])]
        .sort((a, b) => compareCodeUnits(a.changeId, b.changeId))
        .map(copyComponent),

    get: async (envId, changeId) => {
      const row = this.componentRows.get(envId)?.get(changeId)
      return row ? copyComponent(row) : null
    },

    upsert: async (component) => {
      assertComponent(component)
      this.assertEnvironment(component.envId)
      this.writeComponent(component)
    },

    remove: async (envId, changeId) => {
      this.componentRows.get(envId)?.delete(changeId)
    },
  }

  readonly orgSyncs: TrackingStorage['orgSyncs'] = {
    start: async (input) => {
      assertKind(input.kind)
      this.assertEnvironment(input.envId)
      const running = this.runningRow(input.envId)
      if (running) throw syncRunningError(running)
      const sync: OrgSync = {
        id: this.newId(),
        envId: input.envId,
        kind: input.kind,
        status: 'running',
        changedCount: 0,
        deletedCount: 0,
        unmappedSections: [],
        commitSha: null,
        errorMessage: null,
        ownerId: input.ownerId,
        startedAt: this.timestamp(),
        finishedAt: null,
      }
      this.seq += 1
      this.syncRows.set(sync.id, { seq: this.seq, value: sync })
      return copySync(sync)
    },

    finish: async (id, outcome, commit) => {
      assertOutcome(outcome, commit)
      const row = this.syncRows.get(id)
      if (!row || row.value.status !== 'running') return null
      const envId = row.value.envId
      row.value = {
        ...row.value,
        status: outcome.status,
        changedCount: outcome.changedCount,
        deletedCount: outcome.deletedCount,
        unmappedSections: [...outcome.unmappedSections],
        commitSha: outcome.commitSha,
        errorMessage: outcome.errorMessage,
        finishedAt: this.timestamp(),
      }
      if (commit) {
        for (const component of commit.upsert) this.writeComponent({ ...component, envId })
        for (const changeId of commit.remove) this.componentRows.get(envId)?.delete(changeId)
        if (commit.syncPoint) {
          this.pointRows.set(envId, {
            envId,
            auditAt: commit.syncPoint.auditAt,
            auditId: commit.syncPoint.auditId,
            syncedAt: commit.syncPoint.syncedAt,
          })
        }
      }
      return copySync(row.value)
    },

    get: async (id) => {
      const row = this.syncRows.get(id)
      return row ? copySync(row.value) : null
    },

    running: async (envId) => {
      const row = this.runningRow(envId)
      return row ? copySync(row) : null
    },

    listRecent: async (envId, limit) =>
      this.syncsWhere((sync) => sync.envId === envId)
        .sort(
          (a, b) =>
            compareCodeUnits(b.value.startedAt, a.value.startedAt) || b.seq - a.seq,
        )
        .slice(0, recentLimit(limit))
        .map((row) => copySync(row.value)),

    listRunning: async () =>
      this.syncsWhere((sync) => sync.status === 'running')
        .sort((a, b) => compareCodeUnits(a.value.startedAt, b.value.startedAt) || a.seq - b.seq)
        .map((row) => copySync(row.value)),
  }

  readonly trackingHistory: TrackingStorage['trackingHistory'] = {
    deleteAllForEnv: async (envId) => {
      const running = this.runningRow(envId)
      if (running) throw syncRunningError(running)
      this.pointRows.delete(envId)
      this.componentRows.delete(envId)
      for (const [id, row] of this.syncRows) {
        if (row.value.envId === envId) this.syncRows.delete(id)
      }
    },
  }
}
