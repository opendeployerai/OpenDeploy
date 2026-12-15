// The data migration namespaces of MemoryStorage (migration 7).
//
// They behave exactly as SqliteDataMigrationStore (./sqlite/data-migration.ts);
// the checks both run before a write are in ./data-migration-rules.ts.
// - Plan names are unique per mode ignoring case among live plans (R1.3), as
//   the `migration_plans_name` index enforces. Delete is soft: the plan stops
//   being listed or read, frees its name, and keeps its runs and ID_Map (R1.7).
// - At most one pending or running non-dry run per (mode, targetEnvId), as
//   the `migration_runs_one_active_per_target` index enforces (R13.5). A
//   finished run or comparison never becomes active again.
// - An ID_Map write replaces the entry on (mode, source org, target org,
//   object, source id) and clears rolledBackAt (R8.6, R11.1). `forObject` and
//   `forRuns` read pages ordered by key, as the SQLite store does.
// - Migration_Run and Run_Step writes feed the change feed under
//   'migration_run' (keyed by run id), Data_Comparison writes under
//   'data_comparison', once per row written, as the migration 7 triggers do.
// Every read returns copies, so callers cannot change stored rows.

import { StorageNotFoundError } from './errors'
import {
  MIGRATION_PAGE_SIZE,
  applyPlanPatch,
  assertIdMapScope,
  assertNotReactivated,
  compareCodeUnits,
  compareRunRecords,
  duplicateSeqError,
  environmentUnknownError,
  holdsTarget,
  isActiveMigrationStatus,
  migrationListLimit,
  newestFirst,
  nextMigrationFinishedAt,
  normalizeComparisonPatch,
  normalizeIdMapPut,
  normalizeNewComparison,
  normalizeNewPlan,
  normalizeNewRun,
  normalizeNewSteps,
  normalizePlanPatch,
  normalizeRunPatch,
  normalizeRunRecord,
  normalizeStepPatch,
  oldestFirst,
  planNameTakenError,
  samePlanEnvironmentError,
  type PlanValues,
} from './data-migration-rules'
import type { ChangeFeedEntity } from './memory-agent'
import type { DataMigrationStorage, IdMapScope, OrgSourceMode } from './types'
import type {
  DataComparison,
  IdMapEntry,
  MigrationPlan,
  MigrationRun,
  RunRecord,
  RunStep,
} from '../data-migration/types'

function copy<T>(value: T): T {
  return structuredClone(value)
}

/** Composite key; NUL cannot appear in an id. */
function key(...parts: string[]): string {
  return parts.join('\u0000')
}

type StoredPlan = { plan: MigrationPlan; nameKey: string; deletedAt: string | null }

export class MemoryDataMigrationStore {
  private readonly planRows = new Map<string, StoredPlan>()
  private readonly runRows = new Map<string, MigrationRun>()
  private readonly stepRows = new Map<string, RunStep>()
  /** Keyed by (mode, sourceOrgId, targetOrgId, object, sourceId). */
  private readonly idMapRows = new Map<string, IdMapEntry>()
  /** Keyed by (runId, targetId). */
  private readonly recordRows = new Map<string, RunRecord>()
  private readonly comparisonRows = new Map<string, DataComparison>()

  /**
   * `timestamp` gives the ISO-8601 time of a write; `newId` the id of a new
   * row; `touchFeed` records one change feed write; `environmentExists`
   * tells whether an Environment row exists.
   */
  constructor(
    private readonly timestamp: () => string,
    private readonly newId: () => string,
    private readonly touchFeed: (entity: ChangeFeedEntity, id: string) => void,
    private readonly environmentExists: (envId: string) => boolean,
  ) {}

  private livePlan(id: string): StoredPlan | null {
    const row = this.planRows.get(id)
    return row && row.deletedAt === null ? row : null
  }

  /** Same environment, unknown environment, then name taken: the order the SQLite store checks in. */
  private assertPlan(values: PlanValues, exceptId: string | null): void {
    if (values.sourceEnvId === values.targetEnvId) throw samePlanEnvironmentError()
    for (const envId of [values.sourceEnvId, values.targetEnvId]) {
      if (!this.environmentExists(envId)) throw environmentUnknownError(envId)
    }
    for (const row of this.planRows.values()) {
      if (
        row.plan.id !== exceptId &&
        row.deletedAt === null &&
        row.plan.mode === values.mode &&
        row.nameKey === values.nameKey
      ) {
        throw planNameTakenError(values.name)
      }
    }
  }

  private activeRunFor(mode: OrgSourceMode, targetEnvId: string): MigrationRun | null {
    for (const run of this.runRows.values()) {
      if (run.mode === mode && run.targetEnvId === targetEnvId && holdsTarget(run)) return run
    }
    return null
  }

  private inScope(entry: IdMapEntry, scope: IdMapScope): boolean {
    return (
      entry.mode === scope.mode &&
      entry.sourceOrgId === scope.sourceOrgId &&
      entry.targetOrgId === scope.targetOrgId &&
      entry.object === scope.object &&
      entry.rolledBackAt === null
    )
  }

  readonly migrationPlans: DataMigrationStorage['migrationPlans'] = {
    list: async (mode) =>
      [...this.planRows.values()]
        .filter((row) => row.deletedAt === null && row.plan.mode === mode)
        .sort((a, b) => compareCodeUnits(a.nameKey, b.nameKey) || compareCodeUnits(a.plan.id, b.plan.id))
        .map((row) => copy(row.plan)),

    get: async (id) => {
      const row = this.livePlan(id)
      return row ? copy(row.plan) : null
    },

    create: async (input) => {
      const values = normalizeNewPlan(input)
      this.assertPlan(values, null)
      const now = this.timestamp()
      const { nameKey, ...fields } = values
      const plan: MigrationPlan = { id: this.newId(), ...fields, createdAt: now, updatedAt: now }
      this.planRows.set(plan.id, { plan, nameKey, deletedAt: null })
      return copy(plan)
    },

    update: async (id, patch) => {
      const changes = normalizePlanPatch(patch)
      const row = this.livePlan(id)
      if (!row) throw new StorageNotFoundError('migration_plan', id)
      const values = applyPlanPatch(row.plan, changes)
      this.assertPlan(values, id)
      const { nameKey, ...fields } = values
      const plan: MigrationPlan = { ...row.plan, ...fields, updatedAt: this.timestamp() }
      this.planRows.set(id, { plan, nameKey, deletedAt: null })
      return copy(plan)
    },

    delete: async (id) => {
      const row = this.livePlan(id)
      if (!row) return
      row.deletedAt = this.timestamp()
    },
  }

  readonly migrationRuns: DataMigrationStorage['migrationRuns'] = {
    create: async (input) => {
      const values = normalizeNewRun(input)
      if (!this.planRows.has(values.planId)) throw new StorageNotFoundError('migration_plan', values.planId)
      if (values.parentRunId !== null && !this.runRows.has(values.parentRunId)) {
        throw new StorageNotFoundError('migration_run', values.parentRunId)
      }
      if (values.comparisonId !== null && !this.comparisonRows.has(values.comparisonId)) {
        throw new StorageNotFoundError('data_comparison', values.comparisonId)
      }
      if (holdsTarget(values)) {
        const active = this.activeRunFor(values.mode, values.targetEnvId)
        if (active) return { ok: false, reason: 'target_busy', runningId: active.id }
      }
      const startedAt = this.timestamp()
      const run: MigrationRun = {
        id: this.newId(),
        ...values,
        cancelRequested: false,
        totals: null,
        errorMessage: null,
        startedAt,
        finishedAt: isActiveMigrationStatus(values.status) ? null : startedAt,
      }
      this.runRows.set(run.id, run)
      this.touchFeed('migration_run', run.id)
      return { ok: true, run: copy(run) }
    },

    get: async (id) => {
      const run = this.runRows.get(id)
      return run ? copy(run) : null
    },

    listForPlan: async (planId, limit) =>
      [...this.runRows.values()]
        .filter((run) => run.planId === planId)
        .sort(newestFirst)
        .slice(0, migrationListLimit(limit))
        .map(copy),

    listChildren: async (parentRunId) =>
      [...this.runRows.values()]
        .filter((run) => run.parentRunId === parentRunId)
        .sort(oldestFirst)
        .map(copy),

    listActive: async (mode) =>
      [...this.runRows.values()]
        .filter((run) => isActiveMigrationStatus(run.status) && (mode === undefined || run.mode === mode))
        .sort(oldestFirst)
        .map(copy),

    update: async (id, patch) => {
      const changes = normalizeRunPatch(patch)
      const current = this.runRows.get(id)
      if (!current) throw new StorageNotFoundError('migration_run', id)
      const status = changes.status ?? current.status
      assertNotReactivated(current.status, status)
      const next: MigrationRun = {
        ...current,
        ...changes,
        status,
        finishedAt: nextMigrationFinishedAt(current, status, this.timestamp),
      }
      this.runRows.set(id, next)
      this.touchFeed('migration_run', id)
      return copy(next)
    },
  }

  readonly runSteps: DataMigrationStorage['runSteps'] = {
    createMany: async (runId, steps) => {
      const values = normalizeNewSteps(steps)
      if (!this.runRows.has(runId)) throw new StorageNotFoundError('migration_run', runId)
      const taken = new Set<number>()
      for (const step of this.stepRows.values()) if (step.runId === runId) taken.add(step.seq)
      for (const step of values) if (taken.has(step.seq)) throw duplicateSeqError(step.seq)
      return values.map((value) => {
        const step: RunStep = { id: this.newId(), runId, ...value }
        this.stepRows.set(step.id, step)
        this.touchFeed('migration_run', runId)
        return copy(step)
      })
    },

    get: async (id) => {
      const step = this.stepRows.get(id)
      return step ? copy(step) : null
    },

    list: async (runId) =>
      [...this.stepRows.values()]
        .filter((step) => step.runId === runId)
        .sort((a, b) => a.seq - b.seq)
        .map(copy),

    update: async (id, patch) => {
      const changes = normalizeStepPatch(patch)
      const current = this.stepRows.get(id)
      if (!current) throw new StorageNotFoundError('run_step', id)
      const next: RunStep = { ...current, ...changes }
      this.stepRows.set(id, next)
      this.touchFeed('migration_run', current.runId)
      return copy(next)
    },
  }

  readonly idMap: DataMigrationStorage['idMap'] = {
    putMany: async (entries) => {
      if (entries.length === 0) return
      const createdAt = this.timestamp()
      const rows = entries.map((entry) => normalizeIdMapPut(entry, createdAt))
      for (const row of rows) {
        this.idMapRows.set(key(row.mode, row.sourceOrgId, row.targetOrgId, row.object, row.sourceId), row)
      }
    },

    getMany: async (scope, sourceIds) => {
      assertIdMapScope(scope)
      const out = new Map<string, IdMapEntry>()
      for (const sourceId of sourceIds) {
        const row = this.idMapRows.get(key(scope.mode, scope.sourceOrgId, scope.targetOrgId, scope.object, sourceId))
        if (row && row.rolledBackAt === null) out.set(sourceId, copy(row))
      }
      return out
    },

    forObject: (scope) => {
      assertIdMapScope(scope)
      return this.pages(
        (after: IdMapEntry | null) =>
          [...this.idMapRows.values()]
            .filter((row) => this.inScope(row, scope) && (after === null || compareCodeUnits(row.sourceId, after.sourceId) > 0))
            .sort((a, b) => compareCodeUnits(a.sourceId, b.sourceId)),
      )
    },

    count: async (scope) => {
      assertIdMapScope(scope)
      let n = 0
      for (const row of this.idMapRows.values()) if (this.inScope(row, scope)) n += 1
      return n
    },

    markRolledBack: async (scope, targetIds, at) => {
      assertIdMapScope(scope, false)
      const ids = new Set(targetIds)
      let changed = 0
      for (const [rowId, row] of this.idMapRows) {
        if (
          row.mode === scope.mode &&
          row.targetOrgId === scope.targetOrgId &&
          row.object === scope.object &&
          row.rolledBackAt === null &&
          ids.has(row.targetId)
        ) {
          this.idMapRows.set(rowId, { ...row, rolledBackAt: at })
          changed += 1
        }
      }
      return changed
    },
  }

  readonly runRecords: DataMigrationStorage['runRecords'] = {
    putMany: async (records) => {
      const rows = records.map(normalizeRunRecord)
      for (const row of rows) {
        if (!this.runRows.has(row.runId)) throw new StorageNotFoundError('migration_run', row.runId)
      }
      for (const row of rows) this.recordRows.set(key(row.runId, row.targetId), row)
    },

    forRuns: (runIds) => {
      const ids = new Set(runIds)
      return this.pages(
        (after: RunRecord | null) =>
          [...this.recordRows.values()]
            .filter((row) => ids.has(row.runId) && (after === null || compareRunRecords(row, after) > 0))
            .sort(compareRunRecords),
      )
    },

    countForRuns: async (runIds) => {
      const ids = new Set(runIds)
      const counts = new Map<string, { created: number; updated: number }>()
      for (const row of this.recordRows.values()) {
        if (!ids.has(row.runId)) continue
        const entry = counts.get(row.object) ?? { created: 0, updated: 0 }
        if (row.created) entry.created += 1
        else entry.updated += 1
        counts.set(row.object, entry)
      }
      return Object.fromEntries([...counts].sort(([a], [b]) => compareCodeUnits(a, b)))
    },

    deleteForRunsFinishedBefore: async (cutoff) => {
      let deleted = 0
      for (const [rowId, row] of this.recordRows) {
        const finishedAt = this.runRows.get(row.runId)?.finishedAt ?? null
        if (finishedAt !== null && compareCodeUnits(finishedAt, cutoff) < 0) {
          this.recordRows.delete(rowId)
          deleted += 1
        }
      }
      return deleted
    },
  }

  readonly dataComparisons: DataMigrationStorage['dataComparisons'] = {
    create: async (input) => {
      const values = normalizeNewComparison(input)
      if (values.planId !== null && !this.planRows.has(values.planId)) {
        throw new StorageNotFoundError('migration_plan', values.planId)
      }
      const startedAt = this.timestamp()
      const comparison: DataComparison = {
        id: this.newId(),
        ...values,
        jobs: [],
        counts: null,
        errorMessage: null,
        startedAt,
        finishedAt: isActiveMigrationStatus(values.status) ? null : startedAt,
      }
      this.comparisonRows.set(comparison.id, comparison)
      this.touchFeed('data_comparison', comparison.id)
      return copy(comparison)
    },

    get: async (id) => {
      const comparison = this.comparisonRows.get(id)
      return comparison ? copy(comparison) : null
    },

    list: async (mode, limit) =>
      [...this.comparisonRows.values()]
        .filter((comparison) => comparison.mode === mode)
        .sort(newestFirst)
        .slice(0, migrationListLimit(limit))
        .map(copy),

    listActive: async (mode) =>
      [...this.comparisonRows.values()]
        .filter((c) => isActiveMigrationStatus(c.status) && (mode === undefined || c.mode === mode))
        .sort(oldestFirst)
        .map(copy),

    update: async (id, patch) => {
      const changes = normalizeComparisonPatch(patch)
      const current = this.comparisonRows.get(id)
      if (!current) throw new StorageNotFoundError('data_comparison', id)
      const status = changes.status ?? current.status
      assertNotReactivated(current.status, status)
      const next: DataComparison = {
        ...current,
        ...changes,
        status,
        finishedAt: nextMigrationFinishedAt(current, status, this.timestamp),
      }
      this.comparisonRows.set(id, next)
      this.touchFeed('data_comparison', id)
      return copy(next)
    },

    deleteFinishedBefore: async (cutoff) => {
      const referenced = new Set<string>()
      for (const run of this.runRows.values()) {
        if (run.comparisonId !== null) referenced.add(run.comparisonId)
      }
      let deleted = 0
      for (const [id, comparison] of this.comparisonRows) {
        if (isActiveMigrationStatus(comparison.status) || referenced.has(id)) continue
        if (comparison.finishedAt !== null && compareCodeUnits(comparison.finishedAt, cutoff) < 0) {
          this.comparisonRows.delete(id)
          deleted += 1
        }
      }
      return deleted
    },
  }

  /**
   * Streams rows a page at a time. `after(last)` returns the rows that sort
   * after the last row read, in order, so writes between pages are seen the
   * way a keyset query sees them.
   */
  private async *pages<T>(after: (last: T | null) => T[]): AsyncIterable<T> {
    let last: T | null = null
    for (;;) {
      const page = after(last).slice(0, MIGRATION_PAGE_SIZE)
      for (const row of page) yield copy(row)
      if (page.length < MIGRATION_PAGE_SIZE) return
      last = page[page.length - 1]!
    }
  }
}
