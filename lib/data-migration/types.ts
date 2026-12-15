/**
 * Types of the Data_Migrator (design: Data Models).
 *
 * A `MigrationPlan` is stored in `migration_plans`; its objects, rules, and run
 * options are kept in `plan_json` and validated by the zod schema in `plan.ts`.
 * The run, step, ID_Map, Rollback data, and comparison types mirror the tables
 * of Schema_Migration 6.
 */

import type { CliError } from '../salesforce/cli-runner'
import type { OrgSourceMode } from '../storage/types'

// ---------------------------------------------------------------------------
// Migration_Plan

/** How an External_Lookup is filled in the target org (R4). */
export type LookupRule =
  | { kind: 'match'; matchField: string; fallback: 'blank' | 'fail' }
  | { kind: 'fixed'; targetId: string }
  | { kind: 'blank' }

/** How a sensitive field's value is changed before it is loaded (R5). */
export type MaskingRule =
  | { kind: 'fixed'; value: string }
  | { kind: 'scramble' }
  | { kind: 'masked_email' }
  | { kind: 'blank' }

/** How a Plan_Object's records are written to the target org (R2.10). */
export type Operation = { kind: 'insert' } | { kind: 'upsert'; externalIdField: string }

/** The SOQL_Filter of a Plan_Object (R2.7). `null` means no condition or no limit. */
export type SoqlFilter = { condition: string | null; limit: number | null }

export type PlanObject = {
  /** API name of the object, the same in both orgs. */
  object: string
  /** Selected field API names, without `Id`. */
  fields: string[]
  filter: SoqlFilter
  operation: Operation
  /** By field name, External_Lookups only. */
  lookupRules: Record<string, LookupRule>
  /** By field name. */
  maskingRules: Record<string, MaskingRule>
}

export type RunOptions = {
  /** "Skip migrated records". On for new plans (R11.5). */
  skipMigrated: boolean
}

/** What `plan_json` holds. */
export type PlanContent = {
  objects: PlanObject[]
  options: RunOptions
}

export type MigrationPlan = PlanContent & {
  id: string
  mode: OrgSourceMode
  name: string
  sourceEnvId: string
  targetEnvId: string
  /** ISO 8601. */
  createdAt: string
  /** ISO 8601. */
  updatedAt: string
}

/** What the Local_User submits to create or update a plan (R1.2, R1.5). */
export type PlanInput = {
  name: string
  sourceEnvId: string
  targetEnvId: string
  objects?: PlanObject[]
  options?: Partial<RunOptions>
}

/** One row of the plan list (R1.1). */
export type PlanSummary = {
  id: string
  name: string
  sourceEnvId: string
  sourceLabel: string | null
  targetEnvId: string
  targetLabel: string | null
  objectCount: number
  latestRun: { id: string; status: RunStatus; finishedAt: string | null } | null
}

// ---------------------------------------------------------------------------
// Migration_Run and Run_Step

export type Actor = 'user' | 'agent'

export type RunKind = 'dry_run' | 'run' | 'retry' | 'copy_missing' | 'rollback'

export type RunStatus = 'pending' | 'running' | 'succeeded' | 'partially_succeeded' | 'failed' | 'canceled'

/** Final_Status values of a Migration_Run. */
export const FINAL_RUN_STATUSES: readonly RunStatus[] = ['succeeded', 'partially_succeeded', 'failed', 'canceled']

/** The stage a run has reached; written before each CLI command so a restart resumes there. */
export type RunStage =
  | 'prepare'
  | 'export'
  | 'transform-only'
  | 'load'
  | 'deferred'
  | 'delete'
  | 'finish'

export type RunTotals = {
  exported: number
  skipped: number
  processed: number
  succeeded: number
  failed: number
  unprocessed: number
  unmapped: number
  /** Dry_Runs only: what a Migration_Run of the plan would do (R6.2 to R6.4). */
  dryRun?: DryRunReport
}

/** Why a selected field is left out of the load (R2.5, R2.6, R6.2). */
export type ExcludedFieldStatus = 'not_createable' | 'incompatible' | 'source_only' | 'target_only'

/** One Plan_Object in a Dry_Run report (R6.2). Holds names and counts, never record values. */
export type DryRunObjectReport = {
  object: string
  exported: number
  /** Rows that would be skipped because they were already migrated (R11.2). */
  skipped: number
  /** Rows that would be sent to a Load_Job. */
  wouldLoad: number
  /** Rows that would fail before loading (a required lookup cannot be set). */
  wouldFail: number
  /** First-pass Load_Jobs that would be started. */
  loadJobs: number
  /** Selected fields that would not be loaded, with the reason. */
  excludedFields: { field: string; status: ExcludedFieldStatus; reason: string }[]
  /** In_Plan_Lookups that would be set by a second-pass update. */
  deferredFields: string[]
  /** Rows whose match-by-field External_Lookups would be left blank by the fallback (R4.6). */
  lookupBlanked: number
  /** Rows whose match-by-field External_Lookups would fail the row (R4.6). */
  lookupFailed: number
}

/** A problem a Dry_Run found, with its Plan_Object and field when known (R6.4). */
export type DryRunProblem = {
  object: string | null
  field: string | null
  message: string
  /** Rows affected, when the problem is about rows. */
  rows: number | null
  /** True when the problem would stop a Migration_Run rather than fail some rows. */
  blocking: boolean
}

export type DryRunReport = {
  objects: DryRunObjectReport[]
  /** Rows that would be loaded, over every Plan_Object (R6.3). */
  totalRows: number
  /** Load_Jobs that would be started, over every Plan_Object (R6.3). */
  loadJobs: number
  problems: DryRunProblem[]
}

export type MigrationRun = {
  id: string
  mode: OrgSourceMode
  planId: string
  kind: RunKind
  /** The run that a Retry_Run, copy, or Rollback belongs to. */
  parentRunId: string | null
  /** For `copy_missing` runs. */
  comparisonId: string | null
  /** The plan as it was when the run started. */
  planSnapshot: MigrationPlan
  /** For `retry` and `copy_missing` runs: the only source ids to load, per object (R10.6, R16.2). */
  onlySourceIds: Record<string, string[]> | null
  sourceEnvId: string
  targetEnvId: string
  sourceOrgId: string
  targetOrgId: string
  status: RunStatus
  stage: RunStage
  cancelRequested: boolean
  actor: Actor
  totals: RunTotals | null
  errorMessage: string | null
  startedAt: string
  finishedAt: string | null
}

export type StepKind = 'export' | 'load' | 'deferred_update' | 'delete' | 'compare'

export type StepStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'skipped'

export type JobOp = 'export' | 'insert' | 'upsert' | 'update' | 'delete'

export type JobState = 'running' | 'done' | 'failed'

/** One Bulk API job of a step, stored as soon as the start command returns (R7.4, R8.5). */
export type JobRef = {
  jobId: string
  op: JobOp
  /** Username or alias of the org the job runs in. */
  org: string
  /** 0-based chunk index for loads; 0 for exports. */
  chunk: number
  state: JobState
}

export type StepCounts = {
  exported?: number
  skipped?: number
  processed?: number
  succeeded?: number
  failed?: number
  unprocessed?: number
  unmapped?: number
  /** Rollback: records already gone from the target org (R12.4). */
  alreadyDeleted?: number
  /** Rollback: records an upsert updated; they are not deleted (R12.3). */
  updated?: number
  /** Load steps: rows whose match-by-field External_Lookups were left blank by the fallback (R4.6, R6.2). */
  lookupBlanked?: number
  /** Load steps: rows whose match-by-field External_Lookups failed the row (R4.6, R6.2). */
  lookupFailed?: number
  /** Dry_Run load steps: rows that would be loaded (R6.2). */
  wouldLoad?: number
  /** Dry_Run load steps: rows that would fail before loading. */
  wouldFail?: number
  /** Dry_Run load steps: Load_Jobs that would be started (R6.3). */
  loadJobs?: number
}

export type RunStep = {
  id: string
  runId: string
  seq: number
  object: string
  kind: StepKind
  status: StepStatus
  jobs: JobRef[]
  counts: StepCounts
  errorMessage: string | null
  /** Path of the Error_File inside the Migration_Workspace. */
  errorFile: string | null
}

// ---------------------------------------------------------------------------
// ID_Map and Rollback data

export type IdMapOrigin = 'run' | 'comparison'

export type IdMapEntry = {
  mode: OrgSourceMode
  sourceOrgId: string
  targetOrgId: string
  object: string
  sourceId: string
  targetId: string
  /** `null` when `origin = 'comparison'`. */
  runId: string | null
  origin: IdMapOrigin
  createdAt: string
  rolledBackAt: string | null
}

/** One target record a run touched (`run_records`), kept 30 days (R12.7, R13.9). */
export type RunRecord = {
  runId: string
  object: string
  targetId: string
  /** `sf__Created`: true when inserted, false when an upsert updated it. */
  created: boolean
}

// ---------------------------------------------------------------------------
// Data_Comparison

export type MatchKey =
  | { kind: 'id_map' }
  | { kind: 'external_id'; field: string }
  /** One to three fields (Composite_Key). */
  | { kind: 'composite'; fields: string[] }

export type ComparisonObjectSpec = {
  object: string
  comparedFields: string[]
  sourceFilter: SoqlFilter
  /** `null`: the source filter is used in the target org too (R15.3). */
  targetFilter: SoqlFilter | null
  matchKey: MatchKey
}

/** What `spec_json` holds. */
export type ComparisonSpec = {
  objects: ComparisonObjectSpec[]
}

export type ComparisonStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'canceled'

export type ComparisonStage = 'prepare' | 'export-both' | 'index' | 'categorize' | 'finish'

export type ComparisonCategory = 'only_in_source' | 'only_in_target' | 'identical' | 'different' | 'duplicate_key'

export type ComparisonCounts = Record<string, Record<ComparisonCategory, number>>

export type DataComparison = {
  id: string
  mode: OrgSourceMode
  planId: string | null
  sourceEnvId: string
  targetEnvId: string
  spec: ComparisonSpec
  status: ComparisonStatus
  stage: ComparisonStage
  jobs: JobRef[]
  /** By object. */
  counts: ComparisonCounts | null
  errorMessage: string | null
  actor: Actor
  startedAt: string
  finishedAt: string | null
}

// ---------------------------------------------------------------------------
// Errors

export type DataMigrationErrorCode =
  | 'invalid_plan'
  | 'invalid_plan_name'
  | 'same_environment'
  | 'invalid_filter'
  | 'invalid_operation'
  | 'invalid_lookup_rule'
  | 'invalid_masking_rule'
  | 'unknown_field'
  | 'unknown_object'
  | 'plan_cycle'
  | 'environment_unavailable'
  | 'confirmation_mismatch'
  | 'target_busy'
  | 'plan_locked'
  | 'rollback_expired'
  | 'comparison_stale'
  | 'nothing_to_retry'
  | 'nothing_to_copy'
  | 'production_migration_ui_only'
  | 'cli_error'
  | 'not_found'

export type DataMigrationError = {
  code: DataMigrationErrorCode
  message: string
  /** For validator failures: the rule that was broken. */
  rule?: string
  /** The Plan_Object the problem belongs to. */
  object?: string
  /** The field the problem belongs to. */
  field?: string
  /** For `cli_error`: the CLI failure, so routes can pick 502 or 503 (`not_installed`). */
  cliError?: CliError
}

export type DataResult<T> = { ok: true; value: T } | { ok: false; error: DataMigrationError }
