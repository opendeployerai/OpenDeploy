// The data migration namespaces of SqliteStorage (migration 7).
//
// They behave exactly as MemoryDataMigrationStore (../memory-data-migration.ts);
// the checks both run before a write are in ../data-migration-rules.ts. Notes:
// - Plan names and the one-active-run-per-target rule are checked under
//   BEGIN IMMEDIATE so the error can name the conflict. The partial unique
//   indexes `migration_plans_name` and `migration_runs_one_active_per_target`
//   are the backstop across processes (R1.3, R13.5).
// - `idMap.putMany` and `runRecords.putMany` write MIGRATION_BATCH_SIZE rows
//   per statement, passed as one JSON array and read with json_each, in one
//   transaction per call (R8.6, R8.9).
// - `idMap.forObject` and `runRecords.forRuns` stream with keyset pages of
//   MIGRATION_PAGE_SIZE rows, so no cached statement is held open between
//   reads and a large ID_Map is never loaded at once.
// - The migration 7 triggers feed the change feed on every insert and update
//   of migration_runs and run_steps ('migration_run', keyed by run id) and of
//   data_comparisons ('data_comparison').
// - The storage clock is read exactly where MemoryDataMigrationStore reads it.

import type { SQLInputValue } from 'node:sqlite'
import { StorageNotFoundError } from '../errors'
import {
  MIGRATION_PAGE_SIZE,
  applyPlanPatch,
  assertIdMapScope,
  assertNotReactivated,
  chunks,
  duplicateSeqError,
  environmentUnknownError,
  holdsTarget,
  isActiveMigrationStatus,
  migrationListLimit,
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
  planNameTakenError,
  samePlanEnvironmentError,
  type PlanValues,
} from '../data-migration-rules'
import { MIGRATION_BATCH_SIZE, type DataMigrationStorage, type IdMapScope, type OrgSourceMode } from '../types'
import type {
  Actor,
  ComparisonStage,
  ComparisonStatus,
  DataComparison,
  IdMapEntry,
  IdMapOrigin,
  MigrationPlan,
  MigrationRun,
  RunKind,
  RunRecord,
  RunStage,
  RunStatus,
  RunStep,
  StepKind,
  StepStatus,
} from '../../data-migration/types'

/** SQLITE_CONSTRAINT_UNIQUE and SQLITE_CONSTRAINT_PRIMARYKEY. */
const UNIQUE_CODES = new Set([2067, 1555])

/** What the store needs from SqliteStorage: its statement cache, transaction, clock, and ids. */
export type SqliteDataMigrationDeps = {
  one<T>(sql: string, ...params: SQLInputValue[]): T | null
  all<T>(sql: string, ...params: SQLInputValue[]): T[]
  run(sql: string, ...params: SQLInputValue[]): number
  transaction<T>(fn: () => T): T
  timestamp(): string
  newId(): string
}

type PlanRow = {
  id: string
  mode: OrgSourceMode
  name: string
  name_key: string
  source_env_id: string
  target_env_id: string
  plan_json: string
  created_at: string
  updated_at: string
  deleted_at: string | null
}

type RunRow = {
  id: string
  mode: OrgSourceMode
  plan_id: string
  kind: RunKind
  parent_run_id: string | null
  comparison_id: string | null
  plan_snapshot_json: string
  only_source_ids_json: string | null
  source_env_id: string
  target_env_id: string
  source_org_id: string
  target_org_id: string
  status: RunStatus
  stage: RunStage
  cancel_requested: number | bigint
  actor: Actor
  totals_json: string | null
  error_message: string | null
  started_at: string
  finished_at: string | null
}

type StepRow = {
  id: string
  run_id: string
  seq: number | bigint
  object: string
  kind: StepKind
  status: StepStatus
  jobs_json: string
  counts_json: string
  error_message: string | null
  error_file: string | null
}

type IdMapRow = {
  mode: OrgSourceMode
  source_org_id: string
  target_org_id: string
  object: string
  source_id: string
  target_id: string
  run_id: string | null
  origin: IdMapOrigin
  created_at: string
  rolled_back_at: string | null
}

type RecordRow = { run_id: string; object: string; target_id: string; created: number | bigint }

type ComparisonRow = {
  id: string
  mode: OrgSourceMode
  plan_id: string | null
  source_env_id: string
  target_env_id: string
  spec_json: string
  status: ComparisonStatus
  stage: ComparisonStage
  jobs_json: string
  counts_json: string | null
  error_message: string | null
  actor: Actor
  started_at: string
  finished_at: string | null
}

function isUniqueConflict(error: unknown): boolean {
  return error instanceof Error && UNIQUE_CODES.has((error as { errcode?: number }).errcode ?? -1)
}

function parse<T>(text: string): T {
  return JSON.parse(text) as T
}

function parseOrNull<T>(text: string | null): T | null {
  return text === null ? null : (JSON.parse(text) as T)
}

function jsonOrNull(value: unknown): string | null {
  return value === null ? null : JSON.stringify(value)
}

function toPlan(row: PlanRow): MigrationPlan {
  const content = parse<Pick<MigrationPlan, 'objects' | 'options'>>(row.plan_json)
  return {
    id: row.id,
    mode: row.mode,
    name: row.name,
    sourceEnvId: row.source_env_id,
    targetEnvId: row.target_env_id,
    objects: content.objects,
    options: content.options,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function toRun(row: RunRow): MigrationRun {
  return {
    id: row.id,
    mode: row.mode,
    planId: row.plan_id,
    kind: row.kind,
    parentRunId: row.parent_run_id,
    comparisonId: row.comparison_id,
    planSnapshot: parse(row.plan_snapshot_json),
    onlySourceIds: parseOrNull(row.only_source_ids_json),
    sourceEnvId: row.source_env_id,
    targetEnvId: row.target_env_id,
    sourceOrgId: row.source_org_id,
    targetOrgId: row.target_org_id,
    status: row.status,
    stage: row.stage,
    cancelRequested: Number(row.cancel_requested) === 1,
    actor: row.actor,
    totals: parseOrNull(row.totals_json),
    errorMessage: row.error_message,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  }
}

function toStep(row: StepRow): RunStep {
  return {
    id: row.id,
    runId: row.run_id,
    seq: Number(row.seq),
    object: row.object,
    kind: row.kind,
    status: row.status,
    jobs: parse(row.jobs_json),
    counts: parse(row.counts_json),
    errorMessage: row.error_message,
    errorFile: row.error_file,
  }
}

function toIdMap(row: IdMapRow): IdMapEntry {
  return {
    mode: row.mode,
    sourceOrgId: row.source_org_id,
    targetOrgId: row.target_org_id,
    object: row.object,
    sourceId: row.source_id,
    targetId: row.target_id,
    runId: row.run_id,
    origin: row.origin,
    createdAt: row.created_at,
    rolledBackAt: row.rolled_back_at,
  }
}

function toRecord(row: RecordRow): RunRecord {
  return { runId: row.run_id, object: row.object, targetId: row.target_id, created: Number(row.created) === 1 }
}

function toComparison(row: ComparisonRow): DataComparison {
  return {
    id: row.id,
    mode: row.mode,
    planId: row.plan_id,
    sourceEnvId: row.source_env_id,
    targetEnvId: row.target_env_id,
    spec: parse(row.spec_json),
    status: row.status,
    stage: row.stage,
    jobs: parse(row.jobs_json),
    counts: parseOrNull(row.counts_json),
    errorMessage: row.error_message,
    actor: row.actor,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  }
}

const NAME_TAKEN_SQL = `SELECT id FROM migration_plans
  WHERE mode = ? AND name_key = ? AND deleted_at IS NULL AND id <> ? LIMIT 1`

const ACTIVE_RUN_SQL = `SELECT id FROM migration_runs
  WHERE mode = ? AND target_env_id = ? AND status IN ('pending', 'running') AND kind <> 'dry_run'
  ORDER BY started_at, id LIMIT 1`

const ID_MAP_SCOPE = `mode = ? AND source_org_id = ? AND target_org_id = ? AND object = ? AND rolled_back_at IS NULL`

const PUT_ID_MAP_SQL = `INSERT INTO id_map
    (mode, source_org_id, target_org_id, object, source_id, target_id, run_id, origin, created_at, rolled_back_at)
  SELECT json_extract(value, '$.mode'), json_extract(value, '$.sourceOrgId'), json_extract(value, '$.targetOrgId'),
         json_extract(value, '$.object'), json_extract(value, '$.sourceId'), json_extract(value, '$.targetId'),
         json_extract(value, '$.runId'), json_extract(value, '$.origin'), json_extract(value, '$.createdAt'), NULL
    FROM json_each(?) WHERE true
  ON CONFLICT (mode, source_org_id, target_org_id, object, source_id) DO UPDATE SET
    target_id = excluded.target_id,
    run_id = excluded.run_id,
    origin = excluded.origin,
    created_at = excluded.created_at,
    rolled_back_at = NULL`

const PUT_RECORDS_SQL = `INSERT INTO run_records (run_id, object, target_id, created)
  SELECT json_extract(value, '$.runId'), json_extract(value, '$.object'), json_extract(value, '$.targetId'),
         json_extract(value, '$.created')
    FROM json_each(?) WHERE true
  ON CONFLICT (run_id, target_id) DO UPDATE SET object = excluded.object, created = excluded.created`

const IN_RUNS = `run_id IN (SELECT value FROM json_each(?))`

export class SqliteDataMigrationStore {
  constructor(private readonly db: SqliteDataMigrationDeps) {}

  private planRow(id: string): PlanRow | null {
    return this.db.one<PlanRow>('SELECT * FROM migration_plans WHERE id = ?', id)
  }

  private livePlanRow(id: string): PlanRow | null {
    return this.db.one<PlanRow>('SELECT * FROM migration_plans WHERE id = ? AND deleted_at IS NULL', id)
  }

  private runRow(id: string): RunRow | null {
    return this.db.one<RunRow>('SELECT * FROM migration_runs WHERE id = ?', id)
  }

  private stepRow(id: string): StepRow | null {
    return this.db.one<StepRow>('SELECT * FROM run_steps WHERE id = ?', id)
  }

  private comparisonRow(id: string): ComparisonRow | null {
    return this.db.one<ComparisonRow>('SELECT * FROM data_comparisons WHERE id = ?', id)
  }

  private activeRunId(mode: OrgSourceMode, targetEnvId: string): string | null {
    return this.db.one<{ id: string }>(ACTIVE_RUN_SQL, mode, targetEnvId)?.id ?? null
  }

  /** Same environment, unknown environment, then name taken: the order the memory store checks in. */
  private assertPlan(values: PlanValues, exceptId: string): void {
    if (values.sourceEnvId === values.targetEnvId) throw samePlanEnvironmentError()
    for (const envId of [values.sourceEnvId, values.targetEnvId]) {
      if (!this.db.one('SELECT 1 AS found FROM environments WHERE id = ?', envId)) {
        throw environmentUnknownError(envId)
      }
    }
    if (this.db.one(NAME_TAKEN_SQL, values.mode, values.nameKey, exceptId)) throw planNameTakenError(values.name)
  }

  /** Runs a plan write; a conflict on `migration_plans_name` becomes `migration_plan_name_taken`. */
  private guardName<T>(name: string, write: () => T): T {
    try {
      return write()
    } catch (error) {
      if (isUniqueConflict(error)) throw planNameTakenError(name)
      throw error
    }
  }

  readonly migrationPlans: DataMigrationStorage['migrationPlans'] = {
    list: async (mode) =>
      this.db
        .all<PlanRow>(
          'SELECT * FROM migration_plans WHERE mode = ? AND deleted_at IS NULL ORDER BY name_key, id',
          mode,
        )
        .map(toPlan),

    get: async (id) => {
      const row = this.livePlanRow(id)
      return row ? toPlan(row) : null
    },

    create: async (input) => {
      const values = normalizeNewPlan(input)
      return this.db.transaction(() => {
        this.assertPlan(values, '')
        const id = this.db.newId()
        const now = this.db.timestamp()
        this.guardName(values.name, () =>
          this.db.run(
            `INSERT INTO migration_plans
               (id, mode, name, name_key, source_env_id, target_env_id, plan_json, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            id,
            values.mode,
            values.name,
            values.nameKey,
            values.sourceEnvId,
            values.targetEnvId,
            JSON.stringify({ objects: values.objects, options: values.options }),
            now,
            now,
          ),
        )
        return toPlan(this.planRow(id)!)
      })
    },

    update: async (id, patch) => {
      const changes = normalizePlanPatch(patch)
      return this.db.transaction(() => {
        const row = this.livePlanRow(id)
        if (!row) throw new StorageNotFoundError('migration_plan', id)
        const values = applyPlanPatch(toPlan(row), changes)
        this.assertPlan(values, id)
        this.guardName(values.name, () =>
          this.db.run(
            `UPDATE migration_plans SET
               name = ?, name_key = ?, source_env_id = ?, target_env_id = ?, plan_json = ?, updated_at = ?
             WHERE id = ?`,
            values.name,
            values.nameKey,
            values.sourceEnvId,
            values.targetEnvId,
            JSON.stringify({ objects: values.objects, options: values.options }),
            this.db.timestamp(),
            id,
          ),
        )
        return toPlan(this.planRow(id)!)
      })
    },

    delete: async (id) => {
      this.db.transaction(() => {
        if (!this.livePlanRow(id)) return
        this.db.run('UPDATE migration_plans SET deleted_at = ? WHERE id = ?', this.db.timestamp(), id)
      })
    },
  }

  readonly migrationRuns: DataMigrationStorage['migrationRuns'] = {
    create: async (input) => {
      const values = normalizeNewRun(input)
      return this.db.transaction(() => {
        if (!this.planRow(values.planId)) throw new StorageNotFoundError('migration_plan', values.planId)
        if (values.parentRunId !== null && !this.runRow(values.parentRunId)) {
          throw new StorageNotFoundError('migration_run', values.parentRunId)
        }
        if (values.comparisonId !== null && !this.comparisonRow(values.comparisonId)) {
          throw new StorageNotFoundError('data_comparison', values.comparisonId)
        }
        if (holdsTarget(values)) {
          const active = this.activeRunId(values.mode, values.targetEnvId)
          if (active) return { ok: false as const, reason: 'target_busy' as const, runningId: active }
        }
        const id = this.db.newId()
        const startedAt = this.db.timestamp()
        try {
          this.db.run(
            `INSERT INTO migration_runs
               (id, mode, plan_id, kind, parent_run_id, comparison_id, plan_snapshot_json, only_source_ids_json,
                source_env_id, target_env_id, source_org_id, target_org_id, status, stage, actor,
                started_at, finished_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            id,
            values.mode,
            values.planId,
            values.kind,
            values.parentRunId,
            values.comparisonId,
            JSON.stringify(values.planSnapshot),
            jsonOrNull(values.onlySourceIds),
            values.sourceEnvId,
            values.targetEnvId,
            values.sourceOrgId,
            values.targetOrgId,
            values.status,
            values.stage,
            values.actor,
            startedAt,
            isActiveMigrationStatus(values.status) ? null : startedAt,
          )
        } catch (error) {
          // Another process started a run for the target between our check and insert.
          const active = isUniqueConflict(error) ? this.activeRunId(values.mode, values.targetEnvId) : null
          if (active) return { ok: false as const, reason: 'target_busy' as const, runningId: active }
          throw error
        }
        return { ok: true as const, run: toRun(this.runRow(id)!) }
      })
    },

    get: async (id) => {
      const row = this.runRow(id)
      return row ? toRun(row) : null
    },

    listForPlan: async (planId, limit) =>
      this.db
        .all<RunRow>(
          'SELECT * FROM migration_runs WHERE plan_id = ? ORDER BY started_at DESC, id DESC LIMIT ?',
          planId,
          migrationListLimit(limit),
        )
        .map(toRun),

    listChildren: async (parentRunId) =>
      this.db
        .all<RunRow>(
          'SELECT * FROM migration_runs WHERE parent_run_id = ? ORDER BY started_at, id',
          parentRunId,
        )
        .map(toRun),

    listActive: async (mode) =>
      (mode === undefined
        ? this.db.all<RunRow>(
            `SELECT * FROM migration_runs WHERE status IN ('pending', 'running') ORDER BY started_at, id`,
          )
        : this.db.all<RunRow>(
            `SELECT * FROM migration_runs WHERE mode = ? AND status IN ('pending', 'running')
               ORDER BY started_at, id`,
            mode,
          )
      ).map(toRun),

    update: async (id, patch) => {
      const changes = normalizeRunPatch(patch)
      return this.db.transaction(() => {
        const row = this.runRow(id)
        if (!row) throw new StorageNotFoundError('migration_run', id)
        const current = toRun(row)
        const status = changes.status ?? current.status
        assertNotReactivated(current.status, status)
        const next: MigrationRun = {
          ...current,
          ...changes,
          status,
          finishedAt: nextMigrationFinishedAt(current, status, () => this.db.timestamp()),
        }
        this.db.run(
          `UPDATE migration_runs SET
             status = ?, stage = ?, cancel_requested = ?, totals_json = ?, error_message = ?, finished_at = ?
           WHERE id = ?`,
          next.status,
          next.stage,
          next.cancelRequested ? 1 : 0,
          jsonOrNull(next.totals),
          next.errorMessage,
          next.finishedAt,
          id,
        )
        return toRun(this.runRow(id)!)
      })
    },
  }

  readonly runSteps: DataMigrationStorage['runSteps'] = {
    createMany: async (runId, steps) => {
      const values = normalizeNewSteps(steps)
      return this.db.transaction(() => {
        if (!this.runRow(runId)) throw new StorageNotFoundError('migration_run', runId)
        const taken = new Set(
          this.db
            .all<{ seq: number | bigint }>('SELECT seq FROM run_steps WHERE run_id = ?', runId)
            .map((row) => Number(row.seq)),
        )
        for (const step of values) if (taken.has(step.seq)) throw duplicateSeqError(step.seq)
        return values.map((step) => {
          const id = this.db.newId()
          this.db.run(
            `INSERT INTO run_steps (id, run_id, seq, object, kind, status, jobs_json, counts_json)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            id,
            runId,
            step.seq,
            step.object,
            step.kind,
            step.status,
            JSON.stringify(step.jobs),
            JSON.stringify(step.counts),
          )
          return toStep(this.stepRow(id)!)
        })
      })
    },

    get: async (id) => {
      const row = this.stepRow(id)
      return row ? toStep(row) : null
    },

    list: async (runId) =>
      this.db.all<StepRow>('SELECT * FROM run_steps WHERE run_id = ? ORDER BY seq', runId).map(toStep),

    update: async (id, patch) => {
      const changes = normalizeStepPatch(patch)
      return this.db.transaction(() => {
        const row = this.stepRow(id)
        if (!row) throw new StorageNotFoundError('run_step', id)
        const next: RunStep = { ...toStep(row), ...changes }
        this.db.run(
          `UPDATE run_steps SET status = ?, jobs_json = ?, counts_json = ?, error_message = ?, error_file = ?
           WHERE id = ?`,
          next.status,
          JSON.stringify(next.jobs),
          JSON.stringify(next.counts),
          next.errorMessage,
          next.errorFile,
          id,
        )
        return toStep(this.stepRow(id)!)
      })
    },
  }

  readonly idMap: DataMigrationStorage['idMap'] = {
    putMany: async (entries) => {
      if (entries.length === 0) return
      const createdAt = this.db.timestamp()
      const rows = entries.map((entry) => normalizeIdMapPut(entry, createdAt))
      this.db.transaction(() => {
        for (const batch of chunks(rows, MIGRATION_BATCH_SIZE)) this.db.run(PUT_ID_MAP_SQL, JSON.stringify(batch))
      })
    },

    getMany: async (scope, sourceIds) => {
      assertIdMapScope(scope)
      const found = new Map<string, IdMapEntry>()
      for (const row of this.db.all<IdMapRow>(
        `SELECT * FROM id_map WHERE ${ID_MAP_SCOPE} AND source_id IN (SELECT value FROM json_each(?))`,
        scope.mode,
        scope.sourceOrgId,
        scope.targetOrgId,
        scope.object,
        JSON.stringify(sourceIds),
      )) {
        found.set(row.source_id, toIdMap(row))
      }
      // Map order follows `sourceIds`, as the memory store builds it.
      const out = new Map<string, IdMapEntry>()
      for (const sourceId of sourceIds) {
        const entry = found.get(sourceId)
        if (entry && !out.has(sourceId)) out.set(sourceId, entry)
      }
      return out
    },

    forObject: (scope) => {
      assertIdMapScope(scope)
      return this.idMapPages(scope)
    },

    count: async (scope) => {
      assertIdMapScope(scope)
      const row = this.db.one<{ n: number | bigint }>(
        `SELECT count(*) AS n FROM id_map WHERE ${ID_MAP_SCOPE}`,
        scope.mode,
        scope.sourceOrgId,
        scope.targetOrgId,
        scope.object,
      )
      return Number(row?.n ?? 0)
    },

    markRolledBack: async (scope, targetIds, at) => {
      assertIdMapScope(scope, false)
      return this.db.run(
        `UPDATE id_map SET rolled_back_at = ?
         WHERE mode = ? AND target_org_id = ? AND object = ? AND rolled_back_at IS NULL
           AND target_id IN (SELECT value FROM json_each(?))`,
        at,
        scope.mode,
        scope.targetOrgId,
        scope.object,
        JSON.stringify(targetIds),
      )
    },
  }

  readonly runRecords: DataMigrationStorage['runRecords'] = {
    putMany: async (records) => {
      const rows = records.map(normalizeRunRecord)
      if (rows.length === 0) return
      this.db.transaction(() => {
        for (const runId of new Set(rows.map((row) => row.runId))) {
          if (!this.runRow(runId)) throw new StorageNotFoundError('migration_run', runId)
        }
        for (const batch of chunks(rows, MIGRATION_BATCH_SIZE)) this.db.run(PUT_RECORDS_SQL, JSON.stringify(batch))
      })
    },

    forRuns: (runIds) => this.recordPages([...runIds]),

    countForRuns: async (runIds) => {
      const out: Record<string, { created: number; updated: number }> = {}
      for (const row of this.db.all<{ object: string; created: number | bigint; total: number | bigint }>(
        `SELECT object, sum(created) AS created, count(*) AS total FROM run_records
         WHERE ${IN_RUNS} GROUP BY object ORDER BY object`,
        JSON.stringify(runIds),
      )) {
        const created = Number(row.created)
        out[row.object] = { created, updated: Number(row.total) - created }
      }
      return out
    },

    deleteForRunsFinishedBefore: async (cutoff) =>
      this.db.run(
        `DELETE FROM run_records WHERE run_id IN
           (SELECT id FROM migration_runs WHERE finished_at IS NOT NULL AND finished_at < ?)`,
        cutoff,
      ),
  }

  readonly dataComparisons: DataMigrationStorage['dataComparisons'] = {
    create: async (input) => {
      const values = normalizeNewComparison(input)
      return this.db.transaction(() => {
        if (values.planId !== null && !this.planRow(values.planId)) {
          throw new StorageNotFoundError('migration_plan', values.planId)
        }
        const id = this.db.newId()
        const startedAt = this.db.timestamp()
        this.db.run(
          `INSERT INTO data_comparisons
             (id, mode, plan_id, source_env_id, target_env_id, spec_json, status, stage, actor, started_at, finished_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          id,
          values.mode,
          values.planId,
          values.sourceEnvId,
          values.targetEnvId,
          JSON.stringify(values.spec),
          values.status,
          values.stage,
          values.actor,
          startedAt,
          isActiveMigrationStatus(values.status) ? null : startedAt,
        )
        return toComparison(this.comparisonRow(id)!)
      })
    },

    get: async (id) => {
      const row = this.comparisonRow(id)
      return row ? toComparison(row) : null
    },

    list: async (mode, limit) =>
      this.db
        .all<ComparisonRow>(
          'SELECT * FROM data_comparisons WHERE mode = ? ORDER BY started_at DESC, id DESC LIMIT ?',
          mode,
          migrationListLimit(limit),
        )
        .map(toComparison),

    listActive: async (mode) =>
      (mode === undefined
        ? this.db.all<ComparisonRow>(
            `SELECT * FROM data_comparisons WHERE status IN ('pending', 'running') ORDER BY started_at, id`,
          )
        : this.db.all<ComparisonRow>(
            `SELECT * FROM data_comparisons WHERE mode = ? AND status IN ('pending', 'running')
               ORDER BY started_at, id`,
            mode,
          )
      ).map(toComparison),

    update: async (id, patch) => {
      const changes = normalizeComparisonPatch(patch)
      return this.db.transaction(() => {
        const row = this.comparisonRow(id)
        if (!row) throw new StorageNotFoundError('data_comparison', id)
        const current = toComparison(row)
        const status = changes.status ?? current.status
        assertNotReactivated(current.status, status)
        const next: DataComparison = {
          ...current,
          ...changes,
          status,
          finishedAt: nextMigrationFinishedAt(current, status, () => this.db.timestamp()),
        }
        this.db.run(
          `UPDATE data_comparisons SET
             status = ?, stage = ?, jobs_json = ?, counts_json = ?, error_message = ?, finished_at = ?
           WHERE id = ?`,
          next.status,
          next.stage,
          JSON.stringify(next.jobs),
          jsonOrNull(next.counts),
          next.errorMessage,
          next.finishedAt,
          id,
        )
        return toComparison(this.comparisonRow(id)!)
      })
    },

    deleteFinishedBefore: async (cutoff) =>
      this.db.run(
        `DELETE FROM data_comparisons
         WHERE status NOT IN ('pending', 'running') AND finished_at IS NOT NULL AND finished_at < ?
           AND id NOT IN (SELECT comparison_id FROM migration_runs WHERE comparison_id IS NOT NULL)`,
        cutoff,
      ),
  }

  /** Active entries of the scope after the last source id read, a page at a time. */
  private async *idMapPages(scope: IdMapScope): AsyncIterable<IdMapEntry> {
    let after = ''
    for (;;) {
      const page = this.db.all<IdMapRow>(
        `SELECT * FROM id_map WHERE ${ID_MAP_SCOPE} AND source_id > ? ORDER BY source_id LIMIT ?`,
        scope.mode,
        scope.sourceOrgId,
        scope.targetOrgId,
        scope.object,
        after,
        MIGRATION_PAGE_SIZE,
      )
      for (const row of page) yield toIdMap(row)
      if (page.length < MIGRATION_PAGE_SIZE) return
      after = page[page.length - 1]!.source_id
    }
  }

  /** Records of the runs after the last (object, targetId, runId) read, a page at a time. */
  private async *recordPages(runIds: string[]): AsyncIterable<RunRecord> {
    const ids = JSON.stringify(runIds)
    let after: RecordRow = { run_id: '', object: '', target_id: '', created: 0 }
    for (;;) {
      const page = this.db.all<RecordRow>(
        `SELECT * FROM run_records WHERE ${IN_RUNS} AND (object, target_id, run_id) > (?, ?, ?)
         ORDER BY object, target_id, run_id LIMIT ?`,
        ids,
        after.object,
        after.target_id,
        after.run_id,
        MIGRATION_PAGE_SIZE,
      )
      for (const row of page) yield toRecord(row)
      if (page.length < MIGRATION_PAGE_SIZE) return
      after = page[page.length - 1]!
    }
  }
}
