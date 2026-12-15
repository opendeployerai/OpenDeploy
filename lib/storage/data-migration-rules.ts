// Checks shared by MemoryDataMigrationStore and SqliteDataMigrationStore
// (migration 7), so both backends refuse the same values with the same error
// and store the same normalized values. The migration 7 CHECKs, foreign keys,
// and partial unique indexes are the backstop.
//
// The plan content (objects, rules, options) is validated in full by the zod
// schema in lib/data-migration/plan.ts; storage only checks the shapes it
// needs to store and read the values back.

import { StorageConstraintError } from './errors'
import { compareCodeUnits } from './org-lifecycle-rules'
import {
  MIGRATION_LIST_DEFAULT,
  MIGRATION_LIST_MAX,
  type DataComparisonPatch,
  type IdMapPut,
  type IdMapScope,
  type MigrationPlanPatch,
  type MigrationRunPatch,
  type NewDataComparison,
  type NewMigrationPlan,
  type NewMigrationRun,
  type NewRunStep,
  type OrgSourceMode,
  type RunStepPatch,
} from './types'
import type {
  ComparisonStage,
  ComparisonStatus,
  IdMapEntry,
  MigrationPlan,
  MigrationRun,
  RunKind,
  RunRecord,
  RunStage,
  RunStatus,
  RunStep,
  StepKind,
  StepStatus,
} from '../data-migration/types'

export { compareCodeUnits }

const MODES: readonly OrgSourceMode[] = ['cli', 'sample']
const RUN_KINDS: readonly RunKind[] = ['dry_run', 'run', 'retry', 'copy_missing', 'rollback']
const RUN_STATUSES: readonly RunStatus[] = [
  'pending',
  'running',
  'succeeded',
  'partially_succeeded',
  'failed',
  'canceled',
]
const RUN_STAGES: readonly RunStage[] = ['prepare', 'export', 'transform-only', 'load', 'deferred', 'delete', 'finish']
const STEP_KINDS: readonly StepKind[] = ['export', 'load', 'deferred_update', 'delete', 'compare']
const STEP_STATUSES: readonly StepStatus[] = ['pending', 'running', 'succeeded', 'failed', 'skipped']
const COMPARISON_STATUSES: readonly ComparisonStatus[] = ['pending', 'running', 'succeeded', 'failed', 'canceled']
const COMPARISON_STAGES: readonly ComparisonStage[] = ['prepare', 'export-both', 'index', 'categorize', 'finish']

/** Longest Migration_Plan name, in characters (R1.3). */
export const PLAN_NAME_MAX = 80

/** Rows per page that `idMap.forObject` and `runRecords.forRuns` read at a time. */
export const MIGRATION_PAGE_SIZE = 500

function invalid(message: string): StorageConstraintError {
  return new StorageConstraintError('migration_value_invalid', message)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value !== ''
}

function isStringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === 'string'
}

function oneOf<T extends string>(values: readonly T[], value: unknown, what: string): T {
  if (!values.includes(value as T)) throw invalid(`Unknown ${what} ${String(value)}.`)
  return value as T
}

/** The value as it reads back from a JSON column, so both backends return the same thing. */
export function migrationJson<T>(value: T): T {
  const text = JSON.stringify(value)
  if (text === undefined) throw invalid('A data migration value must be JSON.')
  return JSON.parse(text) as T
}

export function assertMigrationMode(mode: unknown): OrgSourceMode {
  return oneOf(MODES, mode, 'org data source mode')
}

function assertActor(actor: unknown): 'user' | 'agent' {
  if (actor !== 'user' && actor !== 'agent') throw invalid(`Unknown actor ${String(actor)}.`)
  return actor
}

/** Pending and running runs and comparisons are active; every other status is final. */
export function isActiveMigrationStatus(status: RunStatus | ComparisonStatus): boolean {
  return status === 'pending' || status === 'running'
}

/**
 * finishedAt after a status change: set to `now` when the status becomes
 * final and kept when a final status changes to another final status.
 */
export function nextMigrationFinishedAt(
  previous: { status: RunStatus | ComparisonStatus; finishedAt: string | null },
  status: RunStatus | ComparisonStatus,
  now: () => string,
): string | null {
  if (isActiveMigrationStatus(status)) return null
  if (!isActiveMigrationStatus(previous.status) && previous.finishedAt !== null) return previous.finishedAt
  return now()
}

/** A finished run or comparison never becomes active again, so the one-active rule holds on update. */
export function assertNotReactivated(
  current: RunStatus | ComparisonStatus,
  next: RunStatus | ComparisonStatus,
): void {
  if (!isActiveMigrationStatus(current) && isActiveMigrationStatus(next)) {
    throw invalid(`A ${current} run or comparison cannot become ${next} again.`)
  }
}

/** `undefined` and NaN give the default page size; other values are clamped to 0 to the maximum. */
export function migrationListLimit(limit: number | undefined): number {
  if (limit === undefined || Number.isNaN(limit)) return MIGRATION_LIST_DEFAULT
  return Math.min(MIGRATION_LIST_MAX, Math.max(0, Math.floor(limit)))
}

/** startedAt descending, ties by id descending. */
export function newestFirst(a: { startedAt: string; id: string }, b: { startedAt: string; id: string }): number {
  return compareCodeUnits(b.startedAt, a.startedAt) || compareCodeUnits(b.id, a.id)
}

/** startedAt ascending, ties by id ascending. */
export function oldestFirst(a: { startedAt: string; id: string }, b: { startedAt: string; id: string }): number {
  return compareCodeUnits(a.startedAt, b.startedAt) || compareCodeUnits(a.id, b.id)
}

/** Splits `items` into slices of at most `size`. */
export function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

// --- Plans -------------------------------------------------------------------

/** The trimmed name and its case-folded key (`name_key`, R1.3). */
export function normalizePlanName(name: unknown): { name: string; nameKey: string } {
  if (typeof name !== 'string') throw invalid('A migration plan needs a name.')
  const trimmed = name.trim()
  const length = [...trimmed].length
  if (length < 1 || length > PLAN_NAME_MAX) {
    throw invalid(`A migration plan name must be 1 to ${PLAN_NAME_MAX} characters.`)
  }
  return { name: trimmed, nameKey: trimmed.toLowerCase() }
}

function planObjects(value: unknown): MigrationPlan['objects'] {
  if (!Array.isArray(value) || !value.every(isPlainObject)) {
    throw invalid('Migration plan objects must be a list of objects.')
  }
  return migrationJson(value as MigrationPlan['objects'])
}

function planOptions(value: unknown): MigrationPlan['options'] {
  if (!isPlainObject(value)) throw invalid('Migration plan options must be an object.')
  return migrationJson(value as MigrationPlan['options'])
}

/** The stored values of a plan, before id and timestamps. */
export type PlanValues = Omit<MigrationPlan, 'id' | 'createdAt' | 'updatedAt'> & { nameKey: string }

export function normalizeNewPlan(input: NewMigrationPlan): PlanValues {
  const mode = assertMigrationMode(input.mode)
  const { name, nameKey } = normalizePlanName(input.name)
  if (!isNonEmptyString(input.sourceEnvId) || !isNonEmptyString(input.targetEnvId)) {
    throw invalid('A migration plan needs a source and a target environment.')
  }
  return {
    mode,
    name,
    nameKey,
    sourceEnvId: input.sourceEnvId,
    targetEnvId: input.targetEnvId,
    objects: planObjects(input.objects),
    options: planOptions(input.options),
  }
}

/** Checks the patch fields on their own; `applyPlanPatch` merges them over the stored plan. */
export function normalizePlanPatch(patch: MigrationPlanPatch): MigrationPlanPatch & { nameKey?: string } {
  const out: MigrationPlanPatch & { nameKey?: string } = {}
  if (patch.name !== undefined) Object.assign(out, normalizePlanName(patch.name))
  for (const field of ['sourceEnvId', 'targetEnvId'] as const) {
    const value = patch[field]
    if (value === undefined) continue
    if (!isNonEmptyString(value)) throw invalid(`The migration plan ${field} must be an environment id.`)
    out[field] = value
  }
  if (patch.objects !== undefined) out.objects = planObjects(patch.objects)
  if (patch.options !== undefined) out.options = planOptions(patch.options)
  return out
}

export function applyPlanPatch(current: MigrationPlan, changes: ReturnType<typeof normalizePlanPatch>): PlanValues {
  return {
    mode: current.mode,
    name: changes.name ?? current.name,
    nameKey: changes.nameKey ?? current.name.toLowerCase(),
    sourceEnvId: changes.sourceEnvId ?? current.sourceEnvId,
    targetEnvId: changes.targetEnvId ?? current.targetEnvId,
    objects: changes.objects ?? current.objects,
    options: changes.options ?? current.options,
  }
}

export function samePlanEnvironmentError(): StorageConstraintError {
  return new StorageConstraintError(
    'migration_plan_same_environment',
    'The source and target of a migration plan must be different environments.',
  )
}

export function planNameTakenError(name: string): StorageConstraintError {
  return new StorageConstraintError(
    'migration_plan_name_taken',
    `Another migration plan is already named "${name}".`,
  )
}

export function environmentUnknownError(envId: string): StorageConstraintError {
  return new StorageConstraintError('environment_unknown', `No environment has the id ${envId}.`)
}

// --- Runs --------------------------------------------------------------------

function onlySourceIds(value: unknown): Record<string, string[]> | null {
  if (value === null || value === undefined) return null
  if (
    !isPlainObject(value) ||
    !Object.values(value).every((ids) => Array.isArray(ids) && ids.every((id) => typeof id === 'string'))
  ) {
    throw invalid('Only-source-ids must map object names to lists of record ids.')
  }
  return migrationJson(value as Record<string, string[]>)
}

function totalsOrNull(value: unknown): MigrationRun['totals'] {
  if (value === null) return null
  if (!isPlainObject(value)) throw invalid('Run totals must be an object.')
  return migrationJson(value as NonNullable<MigrationRun['totals']>)
}

/** The insert values with defaults applied and JSON values normalized. */
export type RunValues = Required<NewMigrationRun>

export function normalizeNewRun(input: NewMigrationRun): RunValues {
  const mode = assertMigrationMode(input.mode)
  const kind = oneOf(RUN_KINDS, input.kind, 'run kind')
  const status = oneOf(RUN_STATUSES, input.status ?? 'pending', 'run status')
  const stage = oneOf(RUN_STAGES, input.stage ?? 'prepare', 'run stage')
  const actor = assertActor(input.actor)
  for (const field of ['planId', 'sourceEnvId', 'targetEnvId', 'sourceOrgId', 'targetOrgId'] as const) {
    if (!isNonEmptyString(input[field])) throw invalid(`A migration run needs ${field}.`)
  }
  for (const field of ['parentRunId', 'comparisonId'] as const) {
    const value = input[field]
    if (value !== undefined && value !== null && !isNonEmptyString(value)) {
      throw invalid(`The migration run ${field} must be an id or null.`)
    }
  }
  if (!isPlainObject(input.planSnapshot)) throw invalid('A migration run needs a plan snapshot.')
  return {
    mode,
    planId: input.planId,
    kind,
    planSnapshot: migrationJson(input.planSnapshot),
    sourceEnvId: input.sourceEnvId,
    targetEnvId: input.targetEnvId,
    sourceOrgId: input.sourceOrgId,
    targetOrgId: input.targetOrgId,
    actor,
    parentRunId: input.parentRunId ?? null,
    comparisonId: input.comparisonId ?? null,
    onlySourceIds: onlySourceIds(input.onlySourceIds),
    status,
    stage,
  }
}

/** Whether the run counts toward the one-active-run-per-target rule (R13.5). */
export function holdsTarget(run: { kind: RunKind; status: RunStatus }): boolean {
  return run.kind !== 'dry_run' && isActiveMigrationStatus(run.status)
}

export function normalizeRunPatch(patch: MigrationRunPatch): MigrationRunPatch {
  const out: MigrationRunPatch = {}
  if (patch.status !== undefined) out.status = oneOf(RUN_STATUSES, patch.status, 'run status')
  if (patch.stage !== undefined) out.stage = oneOf(RUN_STAGES, patch.stage, 'run stage')
  if (patch.cancelRequested !== undefined) {
    if (typeof patch.cancelRequested !== 'boolean') throw invalid('cancelRequested must be true or false.')
    out.cancelRequested = patch.cancelRequested
  }
  if (patch.totals !== undefined) out.totals = totalsOrNull(patch.totals)
  if (patch.errorMessage !== undefined) {
    if (!isStringOrNull(patch.errorMessage)) throw invalid('A run error message must be a string or null.')
    out.errorMessage = patch.errorMessage
  }
  return out
}

// --- Steps -------------------------------------------------------------------

function stepJobs(value: unknown): RunStep['jobs'] {
  if (!Array.isArray(value)) throw invalid('Step jobs must be a list.')
  return migrationJson(value as RunStep['jobs'])
}

function stepCounts(value: unknown): RunStep['counts'] {
  if (!isPlainObject(value)) throw invalid('Step counts must be an object.')
  return migrationJson(value as RunStep['counts'])
}

export type StepValues = Omit<RunStep, 'id' | 'runId'>

/** Checks each step and that `seq` is a whole number from 0 and unique within the batch. */
export function normalizeNewSteps(steps: readonly NewRunStep[]): StepValues[] {
  const seen = new Set<number>()
  return steps.map((step) => {
    if (!Number.isSafeInteger(step.seq) || step.seq < 0) throw invalid('A step seq must be a whole number from 0.')
    if (seen.has(step.seq)) throw duplicateSeqError(step.seq)
    seen.add(step.seq)
    if (!isNonEmptyString(step.object)) throw invalid('A step needs an object name.')
    return {
      seq: step.seq,
      object: step.object,
      kind: oneOf(STEP_KINDS, step.kind, 'step kind'),
      status: oneOf(STEP_STATUSES, step.status ?? 'pending', 'step status'),
      jobs: stepJobs(step.jobs ?? []),
      counts: stepCounts(step.counts ?? {}),
      errorMessage: null,
      errorFile: null,
    }
  })
}

export function duplicateSeqError(seq: number): StorageConstraintError {
  return invalid(`The run already has a step with seq ${seq}.`)
}

export function normalizeStepPatch(patch: RunStepPatch): RunStepPatch {
  const out: RunStepPatch = {}
  if (patch.status !== undefined) out.status = oneOf(STEP_STATUSES, patch.status, 'step status')
  if (patch.jobs !== undefined) out.jobs = stepJobs(patch.jobs)
  if (patch.counts !== undefined) out.counts = stepCounts(patch.counts)
  for (const field of ['errorMessage', 'errorFile'] as const) {
    const value = patch[field]
    if (value === undefined) continue
    if (!isStringOrNull(value)) throw invalid(`The step ${field} must be a string or null.`)
    out[field] = value
  }
  return out
}

// --- ID_Map and Rollback data ---------------------------------------------------

export function assertIdMapScope(scope: Partial<IdMapScope>, withSourceOrg = true): void {
  assertMigrationMode(scope.mode)
  const fields = withSourceOrg ? (['sourceOrgId', 'targetOrgId', 'object'] as const) : (['targetOrgId', 'object'] as const)
  for (const field of fields) {
    if (!isNonEmptyString(scope[field])) throw invalid(`An ID_Map scope needs ${field}.`)
  }
}

/** One ID_Map entry as written at `createdAt`: active again, whatever it was before (R8.6, R11.1). */
export function normalizeIdMapPut(entry: IdMapPut, createdAt: string): IdMapEntry {
  assertIdMapScope(entry)
  if (!isNonEmptyString(entry.sourceId) || !isNonEmptyString(entry.targetId)) {
    throw invalid('An ID_Map entry needs a source id and a target id.')
  }
  const origin = oneOf(['run', 'comparison'] as const, entry.origin, 'ID_Map origin')
  if (origin === 'run' ? !isNonEmptyString(entry.runId) : entry.runId !== null) {
    throw invalid('An ID_Map entry has a run id exactly when its origin is a run.')
  }
  return {
    mode: entry.mode,
    sourceOrgId: entry.sourceOrgId,
    targetOrgId: entry.targetOrgId,
    object: entry.object,
    sourceId: entry.sourceId,
    targetId: entry.targetId,
    runId: entry.runId,
    origin,
    createdAt,
    rolledBackAt: null,
  }
}

export function normalizeRunRecord(record: RunRecord): RunRecord {
  if (!isNonEmptyString(record.runId) || !isNonEmptyString(record.object) || !isNonEmptyString(record.targetId)) {
    throw invalid('A run record needs a run id, an object, and a target id.')
  }
  if (typeof record.created !== 'boolean') throw invalid('A run record created flag must be true or false.')
  return { runId: record.runId, object: record.object, targetId: record.targetId, created: record.created }
}

/** (object, targetId, runId) order, the order `runRecords.forRuns` streams in. */
export function compareRunRecords(a: RunRecord, b: RunRecord): number {
  return (
    compareCodeUnits(a.object, b.object) ||
    compareCodeUnits(a.targetId, b.targetId) ||
    compareCodeUnits(a.runId, b.runId)
  )
}

// --- Comparisons ---------------------------------------------------------------

export type ComparisonValues = Required<NewDataComparison>

export function normalizeNewComparison(input: NewDataComparison): ComparisonValues {
  const mode = assertMigrationMode(input.mode)
  if (input.planId !== null && !isNonEmptyString(input.planId)) {
    throw invalid('The comparison plan id must be an id or null.')
  }
  if (!isNonEmptyString(input.sourceEnvId) || !isNonEmptyString(input.targetEnvId)) {
    throw invalid('A data comparison needs a source and a target environment.')
  }
  if (!isPlainObject(input.spec)) throw invalid('A data comparison needs a spec.')
  return {
    mode,
    planId: input.planId,
    sourceEnvId: input.sourceEnvId,
    targetEnvId: input.targetEnvId,
    spec: migrationJson(input.spec),
    actor: assertActor(input.actor),
    status: oneOf(COMPARISON_STATUSES, input.status ?? 'pending', 'comparison status'),
    stage: oneOf(COMPARISON_STAGES, input.stage ?? 'prepare', 'comparison stage'),
  }
}

export function normalizeComparisonPatch(patch: DataComparisonPatch): DataComparisonPatch {
  const out: DataComparisonPatch = {}
  if (patch.status !== undefined) out.status = oneOf(COMPARISON_STATUSES, patch.status, 'comparison status')
  if (patch.stage !== undefined) out.stage = oneOf(COMPARISON_STAGES, patch.stage, 'comparison stage')
  if (patch.jobs !== undefined) out.jobs = stepJobs(patch.jobs)
  if (patch.counts !== undefined) {
    if (patch.counts !== null && !isPlainObject(patch.counts)) throw invalid('Comparison counts must be an object.')
    out.counts = patch.counts === null ? null : migrationJson(patch.counts)
  }
  if (patch.errorMessage !== undefined) {
    if (!isStringOrNull(patch.errorMessage)) throw invalid('A comparison error message must be a string or null.')
    out.errorMessage = patch.errorMessage
  }
  return out
}
