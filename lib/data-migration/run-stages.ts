/**
 * Migration_Run stages (bulk-data-migration design: "Executor", "Migration_Run
 * state machine"; Requirements 3.6, 3.7, 7, 8, 9, 10.2, 10.4, 10.5, 10.7, 11.2
 * to 11.4, 13.8).
 *
 * `driveRun` advances one run through the stages of its kind, starting at the
 * stage stored on the run, and writes every transition to storage before it
 * runs the next CLI command. Every stage can be run again after a restart:
 *
 * - prepare: describes both orgs, classifies lookups, computes the Load_Order
 *   (a cycle fails the run, R3.4), builds every export query, and writes
 *   `prepare.json` (describes and queries only, no record values). Then it
 *   creates the Run_Steps: one export and one load step per Plan_Object in
 *   Load_Order, and a deferred_update step per object with Deferred_Lookups.
 * - export: every export job of the run, at most `maxConcurrentExports` at a
 *   time (R7.1, R7.2). An export step's jobs are its records export (chunk 0),
 *   then the target-id export for the ID_Map validity check, then the
 *   source and target exports of each match-by-field Lookup_Rule. A failed
 *   export fails its step, no new export starts, and the run finishes without
 *   any Load_Job (R7.3).
 * - load: one object at a time in Load_Order (R8.3). The first time an object
 *   is loaded, its rows are transformed (`transformRow`) and split with
 *   `chunkRows` (R8.1, R8.2). The chunk files, `pending/<object>.jsonl`, and a
 *   manifest are written before the first Load_Job starts, so a restart sends
 *   the same rows. Chunks run one after another. When a job finishes, its
 *   results are read (R8.4) and paired by Row_Fingerprint (R8.6 to R8.8,
 *   R8.10); successes go to the ID_Map and to `run_records` with `sf__Created`
 *   (R8.9). A chunk's result marker is written after its writes, which are
 *   upserts, so a restart may process one chunk again without harm. Row
 *   failures do not stop later objects (R10.4).
 * - deferred: a second-pass `update` per object with Deferred_Lookups, with
 *   only the rows `deferredUpdateSet` selects (R9.1 to R9.3).
 * - finish: marks steps that did not run as skipped, sets the Final_Status
 *   (`canceled` when cancel was requested, otherwise `foldRunStatus`, R10.5,
 *   R10.7), stores the totals, and deletes everything but `errors/` (R13.8).
 *
 * The working ID_Map is a ScratchIndex (`index.db`). With "Skip migrated
 * records" on, it is seeded with the stored entries of each Plan_Object whose
 * target record still exists, which the target-id export shows (R11.2,
 * R11.3). Entries this run wrote are always seeded, so a restart keeps them.
 *
 * Cancel (R10.7): the stages check `cancelRequested` before each new job and
 * start none once it is set. A job that is already running is waited for and
 * its results are recorded.
 *
 * Error_Files (R10.2) are `errors/<seq>-<object>-<kind>.csv` with the columns
 * `od:sourceId`, `od:outcome` (`failed` or `unprocessed`), `od:error`, the
 * transformed (masked) values, and one `src:<field>` column per
 * In_Plan_Lookup with the source id before rewriting (design decision 8).
 *
 * Nothing here logs. Record values only go to workspace files and to the
 * target org.
 *
 * Other run kinds (task 9.4):
 *
 * - Dry_Run (R6): prepare, export, then `transform-only`, which transforms
 *   every object in Load_Order exactly as a load would, writes the chunk
 *   files to count Load_Jobs, and starts no Load_Job (R6.1, R6.6). Rows that
 *   would load are added to the working ID_Map with a placeholder target id,
 *   so lookups to records of the same run resolve as they would in a real
 *   run. The report (R6.2 to R6.4) is stored on the run's totals, and finish
 *   deletes the whole workspace (R6.5).
 * - Retry_Run (R10.6): prepare reads the failed and unprocessed rows of the
 *   parent run's load Error_Files (`retrySet`), restricted to
 *   `onlySourceIds`, and writes them as the object's records file. No
 *   records export runs. The load transforms those rows again without
 *   masking (the values are already masked): In_Plan_Lookups and
 *   match-by-field External_Lookups are resolved from the `src:` columns
 *   through the current ID_Map and match maps. A Retry_Run always seeds the
 *   working ID_Map with the valid stored entries of every Plan_Object,
 *   whatever "Skip migrated records" says, because the rows it retries point
 *   at records that earlier runs loaded.
 * - Lookup sidecars (R9.2, R10.6, R13.8): at finish, every run that loads
 *   records writes `lookups/<object>.jsonl` before the cleanup: for each
 *   record it wrote to the ID_Map, the source ids of the In_Plan_Lookups that
 *   are still blank (a Deferred_Lookup or a nillable lookup whose referenced
 *   record was not migrated). The files hold Salesforce ids only, are kept
 *   with `errors/`, and are swept with the Error_Files after 30 days. A
 *   Retry_Run reads the sidecars of its run family (found through
 *   `parentRunId`) in prepare, adds a deferred_update step for each object
 *   with entries, and in the deferred stage sends `deferredUpdateSet` of
 *   those records with its own. Fields an update set are removed from the
 *   family sidecar, so a later retry does not set them again. These updates
 *   add no `run_records`, so a Rollback still deletes exactly the records the
 *   family inserted. Dry_Runs write no sidecar.
 * - Copy runs (`copy_missing`, R16): the stages of a normal run, limited to
 *   `onlySourceIds`. Like a Retry_Run, a copy run always seeds the working
 *   ID_Map with the valid stored entries, so copied children point at the
 *   matched parents that the comparison wrote (`origin = 'comparison'`).
 * - Rollback (R12): prepare collects the run family (`runFamily`), refuses
 *   expired Rollback data (R12.7), builds `rollbackPlan` from `run_records`,
 *   and writes one delete file per object in reverse Load_Order. The delete
 *   stage runs `sf data delete bulk` per object (R12.2), counts
 *   `ENTITY_IS_DELETED` and `INVALID_CROSS_REFERENCE_KEY` as already deleted
 *   (R12.4), marks deleted and already deleted ids rolled back in the ID_Map
 *   (R12.5), and writes the other failures to an Error_File, leaving their
 *   ID_Map entries active (R12.6). Updated records are only counted (R12.3).
 */

import { readFile, rm } from 'node:fs/promises'
import path from 'node:path'

import type { ScratchIndex } from '../storage/scratch-index-types'
import type { IdMapPut, Storage } from '../storage/types'
import { chunkRows, chunkToCsv } from './chunk'
import { openCsvFile, parseCsv, stringifyCsv } from './csv'
import { fieldSelection, type FieldInfo } from './describe'
import type { JobWaiter, WaitOutcome } from './executor'
import { buildExportQuery } from './filter'
import { exactFingerprint, normalizedFingerprint } from './fingerprint'
import { LIVE_READ, type DataGateway, type IngestOp, type IngestResultFiles } from './gateway'
import { classifyLookups, planCycleError, planLoadOrder, type Edge } from './graph'
import { buildMatchMap, matchQuerySpec, type MatchMap, type MatchRecord } from './lookups'
import type { RandomSource } from './masking'
import { createPairer } from './pair'
import {
  classifyDeleteResult,
  deferredUpdateSet,
  foldRunStatus,
  retrySet,
  rollbackPlan,
  runFamily,
  type ErrorRowOutcome,
} from './status'
import { buildTransformContext, transformRow, type PendingRecord, type TransformContext } from './transform'
import type {
  DryRunObjectReport,
  DryRunProblem,
  DryRunReport,
  ExcludedFieldStatus,
  JobRef,
  MigrationRun,
  PlanObject,
  RunKind,
  RunRecord,
  RunStage,
  RunStatus,
  RunStep,
  RunTotals,
  StepCounts,
  StepKind,
} from './types'
import {
  assertInWorkspace,
  cleanupAtFinalStatus,
  ensureWorkspace,
  ERRORS_DIR,
  LOOKUPS_DIR,
  migrationWorkspace,
  restrictWorkspaceModes,
  RUN_RETENTION_MS,
  workspacePath,
  writeWorkspaceFile,
  type Workspace,
} from './workspace'

// ---------------------------------------------------------------------------
// Constants and types

/** Columns every Error_File row starts with. */
export const ERROR_SOURCE_ID_COLUMN = 'od:sourceId'
export const ERROR_OUTCOME_COLUMN = 'od:outcome'
export const ERROR_MESSAGE_COLUMN = 'od:error'
/** Prefix of the column holding an In_Plan_Lookup's source id before rewriting. */
export const SOURCE_LOOKUP_PREFIX = 'src:'

export const UNPROCESSED_MESSAGE = 'The Bulk API did not process this row.'
export const NO_RESULT_MESSAGE = 'No result was returned for this row.'
export const CANCELED_STEP_MESSAGE = 'Not run: the run was canceled.'
export const NOT_RUN_MESSAGE = 'Not run: an earlier step failed.'
export const ENVIRONMENT_UNAVAILABLE_MESSAGE = 'The source or target Environment of the run is no longer available.'

export const ROLLBACK_EXPIRED_MESSAGE = 'The Rollback data of this run has expired, so it cannot be rolled back.'
export const NOTHING_TO_RETRY_MESSAGE = 'The Error_Files of the earlier run hold no failed or unprocessed rows to retry.'
/** Target id given in a Dry_Run to rows that would load, so lookups to them resolve. Never sent to an org. */
export const DRY_RUN_PLACEHOLDER_ID = '000000000000000AAA'

const PREPARE_FILE = 'prepare.json'
const DRY_RUN_FILE = 'dry-run.json'
const ROLLBACK_FILE = 'rollback.json'
const INDEX_FILE = 'index.db'
/** An object API name as it may appear in a workspace file name. */
const SAFE_NAME = /^[A-Za-z][A-Za-z0-9_]{0,79}$/

/** What a stage tells the driver. */
export type StageOutcome =
  /** Go on with the next stage of the run's kind. */
  | 'next'
  /** Skip to `finish` (a step failed, or cancel was requested). */
  | 'finish'
  /** The Monitor_Lease was lost or the executor stopped; leave the run for the next holder. */
  | 'detached'

export type StageDeps = {
  storage: Pick<Storage, 'environments' | 'migrationRuns' | 'runSteps' | 'idMap' | 'runRecords'>
  gateway: DataGateway
  waiter: JobWaiter
  openScratchIndex: (file: string) => ScratchIndex | Promise<ScratchIndex>
  random: RandomSource
  /** False once this process no longer holds the Monitor_Lease. */
  shouldContinue: () => boolean
  maxConcurrentExports: number
  /** Largest Load_Job file. `MAX_CHUNK_BYTES` in production. */
  maxChunkBytes: number
  /** The clock for Rollback retention and rolled-back marks. Defaults to `new Date()`. */
  now?: () => Date
}

/** Org usernames the gateway runs commands against. `null` when the Environment is gone. */
export type RunOrgs = { source: string | null; target: string | null }

export type RunContext = {
  deps: StageDeps
  run: MigrationRun
  ws: Workspace
  sourceOrg: string
  targetOrg: string
  prepared: PreparedRun | null
  idMap: WorkingIdMap | null
}

export type StageHandler = (ctx: RunContext) => Promise<StageOutcome>

/** One export job, decided in prepare. */
export type ExportSpec = {
  /** The Plan_Object whose export step holds the job. */
  object: string
  /** Index of the job on its step. 0 is the records export. */
  chunk: number
  purpose: 'records' | 'target_ids' | 'match'
  side: 'source' | 'target'
  query: string
  /** Relative to the workspace. */
  file: string
  match?: { field: string; referencedObject: string; matchField: string }
}

/** `prepare.json`. Holds describes and queries, never record values. */
export type PreparedRun = {
  version: 1
  loadOrder: string[]
  edges: Edge[]
  deferred: Edge[]
  describes: Record<string, { source: FieldInfo[]; target: FieldInfo[] }>
  exports: ExportSpec[]
  /** Objects whose stored ID_Map entries seed the working ID_Map (skip on, a Retry_Run, or a copy run; entries exist). */
  seedObjects: string[]
  skipMigrated: boolean
  /** Retry_Runs: the objects with rows to retry, in Load_Order. Their rows are in `export/<object>.csv`. */
  retryObjects?: string[]
  /** Retry_Runs: the other runs of the run family whose lookup sidecars the deferred stage reads. */
  familyRunIds?: string[]
  /** Retry_Runs: the objects, in Load_Order, with family records whose In_Plan_Lookups are still blank. */
  familyLookupObjects?: string[]
}

/**
 * One line of `lookups/<object>.jsonl`: a record the run loaded and the
 * source ids of its In_Plan_Lookups that are still blank in the target org
 * (deferred, or left blank because the referenced record was not migrated).
 * Salesforce ids only, never field values (R5.10, R13.8).
 */
export type LookupSidecarEntry = {
  sourceId: string
  targetId: string
  /** Field name to the source id it should point at once that record is migrated. */
  fields: Record<string, string>
}

type ChunkRef = { index: number; startRow: number; rows: number; file: string }

/** `transformed/<object>/manifest.json`. */
type LoadManifest = {
  header: string[]
  types: (string | null)[]
  inPlanFields: string[]
  deferredFields: string[]
  chunks: ChunkRef[]
  skipped: number
  transformFailed: number
  /** Error_File rows of rows that failed in the transform, relative to the workspace. */
  errorPart: string | null
  /**
   * Fields with a `src:<field>` Error_File column, in header order: the
   * In_Plan_Lookups and the match-by-field External_Lookups. A Retry_Run
   * resolves them again from these source ids.
   */
  srcFields?: string[]
  /** Rows with a match-by-field External_Lookup left blank / failed by the fallback (R4.6). */
  lookupBlanked?: number
  lookupFailed?: number
  /** Per match-by-field External_Lookup: rows left blank and rows failed by the fallback. */
  lookupByField?: Record<string, { blanked: number; failed: number }>
  /** Rows failed in the transform, per field named in the failure (`''` when none). */
  failuresByField?: Record<string, number>
  /** Selected fields left out of the load (R2.6). */
  excludedFields?: { field: string; status: ExcludedFieldStatus; reason: string }[]
}

/** `dry-run.json`: the parts of the Dry_Run report that are not step counts. */
type DryRunFile = {
  objects: Record<string, { excludedFields: DryRunObjectReport['excludedFields']; deferredFields: string[] }>
  problems: DryRunProblem[]
}

/** `rollback.json`: the delete files of each object, in delete order. */
type RollbackFile = {
  objects: { object: string; chunks: ChunkRef[]; inserted: number; updated: number }[]
}

/** `transformed/<object>/deferred.json`. */
type DeferredManifest = {
  header: string[]
  chunks: ChunkRef[]
  /** Target id to source id of each update row. */
  sources: Record<string, string>
  /** Retry_Runs: source id of each update row of a family record to the fields it sets, pruned from the sidecars on success. */
  familyFields?: Record<string, string[]>
}

type ChunkCounts = {
  processed: number
  succeeded: number
  failed: number
  unprocessed: number
  unmapped: number
  /** Delete jobs only (R12.4). */
  alreadyDeleted?: number
}

/** `results/<object>/<kind>/<chunk>.json`, written once the chunk's results are stored. */
type ChunkMarker = { counts: ChunkCounts; errorPart: string | null }

/** Stops the run with a message; the current step (if any) is failed with it. */
export class RunFailure extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RunFailure'
  }
}

// ---------------------------------------------------------------------------
// Stage plans

const MIGRATION_STAGES: readonly RunStage[] = ['prepare', 'export', 'load', 'deferred', 'finish']

/** Stages of each run kind. The executor only picks up kinds with an entry. */
export const RUN_STAGE_PLANS: Partial<Record<RunKind, readonly RunStage[]>> = {
  run: MIGRATION_STAGES,
  copy_missing: MIGRATION_STAGES,
  retry: MIGRATION_STAGES,
  dry_run: ['prepare', 'export', 'transform-only', 'finish'],
  rollback: ['prepare', 'delete', 'finish'],
}

export const STAGE_HANDLERS: Partial<Record<RunStage, StageHandler>> = {
  prepare: (ctx) => (ctx.run.kind === 'rollback' ? prepareRollbackStage(ctx) : prepareStage(ctx)),
  export: exportStage,
  'transform-only': transformOnlyStage,
  load: loadStage,
  deferred: deferredStage,
  delete: deleteStage,
}

/** Whether the run's stages read `prepare.json`. */
function usesPrepared(run: MigrationRun): boolean {
  return run.kind !== 'rollback'
}

function nowOf(ctx: RunContext): Date {
  return ctx.deps.now?.() ?? new Date()
}

// ---------------------------------------------------------------------------
// Driver

function errorMessage(error: unknown): string {
  const nested = (error as { error?: { message?: unknown } } | null)?.error?.message
  if (typeof nested === 'string' && nested) return nested
  if (error instanceof Error && error.message) return error.message
  return String(error)
}

/**
 * Runs `run` from its stored stage to a Final_Status, or until the lease is
 * lost. An unexpected error fails the current step and the run.
 */
export async function driveRun(
  deps: StageDeps,
  run: MigrationRun,
  ws: Workspace,
  orgs: RunOrgs,
): Promise<'finished' | 'detached'> {
  const plan = RUN_STAGE_PLANS[run.kind]
  if (!plan) throw new Error(`Runs of kind ${run.kind} are not supported yet.`)
  const ctx: RunContext = {
    deps,
    run,
    ws,
    sourceOrg: orgs.source ?? '',
    targetOrg: orgs.target ?? '',
    prepared: null,
    idMap: null,
  }
  try {
    if (orgs.source === null || orgs.target === null) {
      await finishRun(ctx, ENVIRONMENT_UNAVAILABLE_MESSAGE)
      return 'finished'
    }
    let index = Math.max(0, plan.indexOf(run.stage))
    while (index < plan.length) {
      if (!deps.shouldContinue()) return 'detached'
      const stage = plan[index]
      if (ctx.run.stage !== stage) ctx.run = await deps.storage.migrationRuns.update(run.id, { stage })
      if (stage === 'finish') {
        await finishRun(ctx)
        return 'finished'
      }
      if (stage !== 'prepare' && ctx.prepared === null && usesPrepared(ctx.run)) ctx.prepared = await loadPrepared(ctx)
      const handler = STAGE_HANDLERS[stage]
      if (!handler) throw new Error(`The ${stage} stage is not implemented.`)
      const outcome = await handler(ctx)
      if (outcome === 'detached') return 'detached'
      index = outcome === 'finish' ? plan.indexOf('finish') : index + 1
    }
    return 'finished'
  } catch (error) {
    if (!deps.shouldContinue()) return 'detached'
    const message = errorMessage(error)
    await failRunningStep(ctx, message)
    await finishRun(ctx, message)
    return 'finished'
  } finally {
    ctx.idMap?.close()
    ctx.idMap = null
  }
}

async function loadPrepared(ctx: RunContext): Promise<PreparedRun> {
  const prepared = await readJson<PreparedRun>(ctx.ws, PREPARE_FILE)
  if (!prepared) throw new RunFailure('The prepared run data is missing from the Migration_Workspace.')
  return prepared
}

async function cancelRequested(ctx: RunContext): Promise<boolean> {
  const latest = await ctx.deps.storage.migrationRuns.get(ctx.run.id)
  return latest === null || latest.cancelRequested
}

async function listSteps(ctx: RunContext): Promise<RunStep[]> {
  return ctx.deps.storage.runSteps.list(ctx.run.id)
}

function isFinalStep(step: RunStep): boolean {
  return step.status === 'succeeded' || step.status === 'failed' || step.status === 'skipped'
}

async function failRunningStep(ctx: RunContext, message: string): Promise<void> {
  for (const step of await listSteps(ctx)) {
    if (step.status === 'running') await ctx.deps.storage.runSteps.update(step.id, { status: 'failed', errorMessage: message })
  }
}

function sumTotals(steps: readonly RunStep[]): RunTotals {
  const totals: RunTotals = { exported: 0, skipped: 0, processed: 0, succeeded: 0, failed: 0, unprocessed: 0, unmapped: 0 }
  for (const step of steps) {
    const c = step.counts
    if (step.kind === 'export') totals.exported += c.exported ?? 0
    if (step.kind === 'load') {
      totals.skipped += c.skipped ?? 0
      totals.processed += c.processed ?? 0
      totals.succeeded += c.succeeded ?? 0
      totals.unmapped += c.unmapped ?? 0
    }
    if (step.kind === 'delete') {
      totals.processed += c.processed ?? 0
      totals.succeeded += c.succeeded ?? 0
    }
    if (step.kind === 'load' || step.kind === 'deferred_update' || step.kind === 'delete') {
      totals.failed += c.failed ?? 0
      totals.unprocessed += c.unprocessed ?? 0
    }
  }
  return totals
}

/** The Dry_Run report from its steps, `dry-run.json`, and the failure that stopped it (R6.2 to R6.4). */
async function buildDryRunReport(ctx: RunContext, steps: readonly RunStep[], failure: string | undefined): Promise<DryRunReport> {
  const file = (await readJson<DryRunFile>(ctx.ws, DRY_RUN_FILE)) ?? { objects: {}, problems: [] }
  const problems: DryRunProblem[] = [...file.problems]
  const objects: DryRunObjectReport[] = []
  const order: string[] = []
  for (const step of steps) if (!order.includes(step.object)) order.push(step.object)
  for (const object of order) {
    const exportStep = steps.find((s) => s.kind === 'export' && s.object === object)
    const load = steps.find((s) => s.kind === 'load' && s.object === object)
    const c = load?.counts ?? {}
    const extra = Object.hasOwn(file.objects, object) ? file.objects[object] : undefined
    objects.push({
      object,
      exported: exportStep?.counts.exported ?? 0,
      skipped: c.skipped ?? 0,
      wouldLoad: c.wouldLoad ?? 0,
      wouldFail: c.wouldFail ?? 0,
      loadJobs: c.loadJobs ?? 0,
      excludedFields: extra?.excludedFields ?? [],
      deferredFields: extra?.deferredFields ?? [],
      lookupBlanked: c.lookupBlanked ?? 0,
      lookupFailed: c.lookupFailed ?? 0,
    })
    for (const step of [exportStep, load]) {
      if (step?.status !== 'failed' || step.errorMessage === null) continue
      if (problems.some((p) => p.blocking && p.object === object && p.message === step.errorMessage)) continue
      problems.push({ object, field: null, message: step.errorMessage, rows: null, blocking: true })
    }
  }
  if (failure !== undefined && !problems.some((p) => p.blocking && p.message === failure)) {
    problems.push({ object: null, field: null, message: failure, rows: null, blocking: true })
  }
  return {
    objects,
    totalRows: objects.reduce((n, o) => n + o.wouldLoad, 0),
    loadJobs: objects.reduce((n, o) => n + o.loadJobs, 0),
    problems,
  }
}

/**
 * The finish stage. `failure` forces `failed` (unless cancel was requested)
 * and is stored as the run's error message.
 */
async function finishRun(ctx: RunContext, failure?: string): Promise<void> {
  const { storage } = ctx.deps
  const latest = (await storage.migrationRuns.get(ctx.run.id)) ?? ctx.run
  const canceled = latest.cancelRequested
  let steps = await listSteps(ctx)
  for (const step of steps) {
    if (isFinalStep(step)) continue
    await storage.runSteps.update(step.id, {
      status: 'skipped',
      errorMessage: canceled ? CANCELED_STEP_MESSAGE : NOT_RUN_MESSAGE,
    })
  }
  steps = await listSteps(ctx)
  const status: RunStatus = canceled ? 'canceled' : failure !== undefined ? 'failed' : foldRunStatus(steps)
  const dryRun = ctx.run.kind === 'dry_run'
  const totals: RunTotals = sumTotals(steps)
  // Read before the cleanup deletes the Dry_Run's whole workspace (R6.5).
  if (dryRun) totals.dryRun = await buildDryRunReport(ctx, steps, failure)
  else {
    // Read before the cleanup deletes `pending/` and the load manifests (R9.2, R10.6). The sidecars
    // only help later Retry_Runs, so a failure to write them never changes the Final_Status.
    try {
      await writeLookupSidecars(ctx, steps)
    } catch {
      // Nothing is logged: the error could name workspace files of the run.
    }
  }

  ctx.idMap?.close()
  ctx.idMap = null
  await cleanupAtFinalStatus(ctx.ws, { dryRun })
  ctx.run = await storage.migrationRuns.update(ctx.run.id, {
    stage: 'finish',
    status,
    totals,
    errorMessage: failure ?? latest.errorMessage,
  })
}

// ---------------------------------------------------------------------------
// Workspace files

async function readJson<T>(ws: Workspace, rel: string): Promise<T | null> {
  const file = await assertInWorkspace(ws, rel)
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  try {
    return JSON.parse(text) as T
  } catch {
    // A file cut short by a crash is written again.
    return null
  }
}

async function writeJson(ws: Workspace, rel: string, value: unknown): Promise<void> {
  await writeWorkspaceFile(ws, rel, JSON.stringify(value))
}

async function readPending(ws: Workspace, object: string): Promise<PendingRecord[]> {
  const file = await assertInWorkspace(ws, `pending/${object}.jsonl`)
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  return text
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as PendingRecord)
}

/** Reads the data rows of a workspace CSV file keyed by header, after checking its path. */
async function* readRecords(ws: Workspace, file: string): AsyncGenerator<Record<string, string>> {
  const checked = await assertInWorkspace(ws, file)
  yield* openCsvFile(checked).records()
}

async function countRecords(ws: Workspace, rel: string): Promise<number> {
  let n = 0
  const records = readRecords(ws, rel)
  while (!(await records.next()).done) n++
  return n
}

/** A cell by name, falling back to a case-insensitive match (Salesforce names are case-insensitive). */
function cell(record: Readonly<Record<string, string>>, name: string): string {
  if (Object.hasOwn(record, name)) return record[name]
  const lower = name.toLowerCase()
  for (const key of Object.keys(record)) if (key.toLowerCase() === lower) return record[key]
  return ''
}

function assertSafeName(name: string): string {
  if (!SAFE_NAME.test(name)) throw new RunFailure(`The object name "${name}" cannot be used in a Migration_Workspace file name.`)
  return name
}

// ---------------------------------------------------------------------------
// prepare

function planObject(ctx: RunContext, object: string): PlanObject {
  const found = ctx.run.planSnapshot.objects.find((o) => o.object === object)
  if (!found) throw new RunFailure(`The object ${object} is not in the run's plan.`)
  return found
}

async function prepareStage(ctx: RunContext): Promise<StageOutcome> {
  await ensureWorkspace(ctx.ws, 'export', 'transformed', 'pending', 'results', ERRORS_DIR)
  let prepared = await readJson<PreparedRun>(ctx.ws, PREPARE_FILE)
  if (!prepared) {
    if (await cancelRequested(ctx)) return 'finish'
    prepared = await buildPrepared(ctx)
    await writeJson(ctx.ws, PREPARE_FILE, prepared)
  }
  ctx.prepared = prepared

  const { storage } = ctx.deps
  if ((await listSteps(ctx)).length === 0) {
    const steps: { seq: number; object: string; kind: StepKind }[] = []
    const order = prepared.loadOrder
    // A Retry_Run loads only the objects with rows to retry; a Dry_Run's load steps hold what would load.
    const loaded = prepared.retryObjects ?? order
    for (const object of order) steps.push({ seq: steps.length, object, kind: 'export' })
    for (const object of loaded) steps.push({ seq: steps.length, object, kind: 'load' })
    if (ctx.run.kind !== 'dry_run') {
      // A Retry_Run also updates records of its run family whose lookups now resolve (R10.6).
      const family = prepared.familyLookupObjects ?? []
      for (const object of order) {
        const own = loaded.includes(object) && prepared.deferred.some((e) => e.from === object)
        if (own || family.includes(object)) steps.push({ seq: steps.length, object, kind: 'deferred_update' })
      }
    }
    await storage.runSteps.createMany(ctx.run.id, steps)
  }
  return 'next'
}

async function buildPrepared(ctx: RunContext): Promise<PreparedRun> {
  const { gateway, storage } = ctx.deps
  const { run } = ctx
  const objects = run.planSnapshot.objects
  if (objects.length === 0) throw new RunFailure('The plan has no objects.')
  for (const o of objects) assertSafeName(o.object)

  const describes: PreparedRun['describes'] = {}
  for (const o of objects) {
    const [source, target] = await Promise.all([
      gateway.describe(ctx.sourceOrg, o.object, LIVE_READ),
      gateway.describe(ctx.targetOrg, o.object, LIVE_READ),
    ])
    describes[o.object] = { source, target }
  }

  const { inPlan, external } = classifyLookups(objects, describes)
  const order = planLoadOrder(
    objects.map((o) => o.object),
    inPlan,
  )
  if (!order.ok) {
    const message = planCycleError(order.cycle).message
    if (run.kind === 'dry_run') {
      // The Dry_Run report names each field of the cycle (R3.4, R6.4).
      const problems = order.cycle.map((e) => ({
        object: e.from,
        field: e.field,
        message: `${e.from}.${e.field} is part of a lookup cycle that cannot be deferred.`,
        rows: null,
        blocking: true,
      }))
      await writeJson(ctx.ws, DRY_RUN_FILE, { objects: {}, problems: [...problems, { object: null, field: null, message, rows: null, blocking: true }] } satisfies DryRunFile)
    }
    throw new RunFailure(message)
  }

  const extraDescribes = new Map<string, FieldInfo[]>()
  const describeOther = async (side: 'source' | 'target', object: string): Promise<FieldInfo[]> => {
    const planned = describes[object]
    if (planned) return planned[side]
    const key = `${side}\u0000${object}`
    let fields = extraDescribes.get(key)
    if (!fields) {
      fields = await gateway.describe(side === 'source' ? ctx.sourceOrg : ctx.targetOrg, object, LIVE_READ)
      extraDescribes.set(key, fields)
    }
    return fields
  }
  const query = (result: ReturnType<typeof buildExportQuery>): string => {
    if (!result.ok) throw new RunFailure(result.error.message)
    return result.value
  }

  const skipMigrated = run.planSnapshot.options.skipMigrated
  const retry = run.kind === 'retry'
  // A Retry_Run's rows reference records earlier runs loaded (R10.6), and a copy run's rows reference
  // the matched records the comparison wrote to the ID_Map (R16.3), so both always seed it. Whether
  // rows with an entry are skipped still depends on skipMigrated alone.
  const seedStored = skipMigrated || retry || run.kind === 'copy_missing'
  const exports: ExportSpec[] = []
  const seedObjects: string[] = []
  for (const object of order.order) {
    const o = planObject(ctx, object)
    const d = describes[object]
    // A Retry_Run reads its rows from the parent run's Error_Files instead of exporting them.
    if (!retry) {
      exports.push({
        object,
        chunk: 0,
        purpose: 'records',
        side: 'source',
        query: query(buildExportQuery(object, o.fields, o.filter, { name: object, fields: d.source })),
        file: recordsFileOf(object),
      })
    }
    let chunk = 1
    const scope = { mode: run.mode, sourceOrgId: run.sourceOrgId, targetOrgId: run.targetOrgId, object }
    if (seedStored && (await storage.idMap.count(scope)) > 0) {
      seedObjects.push(object)
      exports.push({
        object,
        chunk: chunk++,
        purpose: 'target_ids',
        side: 'target',
        query: query(buildExportQuery(object, [], { condition: null, limit: null }, { name: object, fields: d.target })),
        file: `export/${object}.target-ids.csv`,
      })
    }
    for (const lookup of external) {
      if (lookup.object !== object) continue
      const rule = Object.hasOwn(o.lookupRules, lookup.field) ? o.lookupRules[lookup.field] : undefined
      if (rule?.kind !== 'match') continue
      const fieldInfo = d.source.find((f) => f.name === lookup.field)
      if (!fieldInfo) continue
      const spec = matchQuerySpec(object, fieldInfo, rule)
      const filter = {
        condition: spec.sobjectType === null ? null : `SobjectType = '${assertSafeName(spec.sobjectType)}'`,
        limit: null,
      }
      for (const referencedObject of spec.objects) {
        assertSafeName(referencedObject)
        for (const side of ['source', 'target'] as const) {
          const fields = await describeOther(side, referencedObject)
          const n = chunk++
          exports.push({
            object,
            chunk: n,
            purpose: 'match',
            side,
            query: query(buildExportQuery(referencedObject, [spec.matchField], filter, { name: referencedObject, fields })),
            file: `export/${object}.match-${n}.${side}.csv`,
            match: { field: lookup.field, referencedObject, matchField: spec.matchField },
          })
        }
      }
    }
  }

  const prepared: PreparedRun = {
    version: 1,
    loadOrder: order.order,
    edges: inPlan,
    deferred: order.deferred,
    describes,
    exports,
    seedObjects,
    skipMigrated,
  }
  if (retry) {
    prepared.retryObjects = await writeRetryRows(ctx, order.order)
    const family = await familyRunIdsOf(ctx)
    const lookupObjects: string[] = []
    for (const object of order.order) {
      const fields = familyLookupFields(prepared, object)
      if (fields.size === 0) continue
      for (const runId of family) {
        const entries = await readSidecar(sidecarWorkspace(ctx, runId), object)
        if (entries.some((e) => Object.keys(e.fields).some((f) => fields.has(f)))) {
          lookupObjects.push(object)
          break
        }
      }
    }
    if (lookupObjects.length > 0) {
      prepared.familyRunIds = family
      prepared.familyLookupObjects = lookupObjects
    }
  }
  return prepared
}

// ---------------------------------------------------------------------------
// Lookup sidecars (R9.2, R10.6, R13.8)

function sidecarFileOf(object: string): string {
  return `${LOOKUPS_DIR}/${assertSafeName(object)}.jsonl`
}

/** The Migration_Workspace of another run in the same Data_Directory. */
function sidecarWorkspace(ctx: RunContext, runId: string): Workspace {
  return migrationWorkspace(runId, path.dirname(ctx.ws.root))
}

async function readSidecar(ws: Workspace, object: string): Promise<LookupSidecarEntry[]> {
  let text: string
  try {
    text = await readFile(await assertInWorkspace(ws, sidecarFileOf(object)), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR') return []
    throw error
  }
  const entries: LookupSidecarEntry[] = []
  for (const line of text.split('\n')) {
    if (line === '') continue
    try {
      entries.push(JSON.parse(line) as LookupSidecarEntry)
    } catch {
      // A line cut short by a crash is dropped; its lookups stay blank.
    }
  }
  return entries
}

/** Writes the sidecar, or deletes it when no entry is left. */
async function writeSidecar(ws: Workspace, object: string, entries: readonly LookupSidecarEntry[]): Promise<void> {
  if (entries.length === 0) {
    await rm(await assertInWorkspace(ws, sidecarFileOf(object)), { force: true })
    return
  }
  await writeWorkspaceFile(ws, sidecarFileOf(object), entries.map((e) => `${JSON.stringify(e)}\n`).join(''))
}

/**
 * The other runs of the Retry_Run's family: the root found through
 * `parentRunId`, and every Retry_Run and copy run below it (a retry of a
 * retry belongs to the same family).
 */
async function familyRunIdsOf(ctx: RunContext): Promise<string[]> {
  const { storage } = ctx.deps
  let root = ctx.run
  const seen = new Set<string>([root.id])
  while ((root.kind === 'retry' || root.kind === 'copy_missing') && root.parentRunId !== null && !seen.has(root.parentRunId)) {
    const parent = await storage.migrationRuns.get(root.parentRunId)
    if (!parent) break
    seen.add(parent.id)
    root = parent
  }
  const runs: MigrationRun[] = [root]
  for (let i = 0; i < runs.length; i++) {
    for (const child of await storage.migrationRuns.listChildren(runs[i].id)) {
      if (!runs.some((r) => r.id === child.id)) runs.push(child)
    }
  }
  const ids = runFamily(root.id, runs)
  return runs.filter((r) => ids.has(r.id) && r.id !== ctx.run.id && r.kind !== 'dry_run' && r.kind !== 'rollback').map((r) => r.id)
}

/** The In_Plan_Lookups of `object` that a second-pass update may set on family records: updateable and nillable in the target. */
function familyLookupFields(prepared: PreparedRun, object: string): Set<string> {
  const target = new Map((prepared.describes[object]?.target ?? []).map((f) => [f.name.toLowerCase(), f]))
  const out = new Set<string>()
  for (const edge of [...prepared.edges, ...prepared.deferred]) {
    if (edge.from !== object) continue
    const info = target.get(edge.field.toLowerCase())
    if (info?.updateable && info.nillable) out.add(edge.field)
  }
  return out
}

/**
 * Writes `lookups/<object>.jsonl` for each object the run loaded: the records
 * this run wrote to the ID_Map whose In_Plan_Lookups are still blank in the
 * target org. That is a lookup whose source id has no target id in the
 * working ID_Map, or a Deferred_Lookup whose second-pass step did not
 * succeed. Later Retry_Runs of the family fill them (R10.6).
 */
async function writeLookupSidecars(ctx: RunContext, steps: readonly RunStep[]): Promise<void> {
  const { run } = ctx
  if (run.kind !== 'run' && run.kind !== 'retry' && run.kind !== 'copy_missing') return
  ctx.prepared ??= await readJson<PreparedRun>(ctx.ws, PREPARE_FILE)
  const prepared = ctx.prepared
  if (!prepared) return
  const { storage } = ctx.deps
  for (const object of prepared.loadOrder) {
    if (!steps.some((s) => s.kind === 'load' && s.object === object)) continue
    const manifest = await readJson<LoadManifest>(ctx.ws, `transformed/${assertSafeName(object)}/manifest.json`)
    if (!manifest || manifest.inPlanFields.length === 0) continue
    const own = new Map<string, string>()
    const scope = { mode: run.mode, sourceOrgId: run.sourceOrgId, targetOrgId: run.targetOrgId, object }
    for await (const entry of storage.idMap.forObject(scope)) if (entry.runId === run.id) own.set(entry.sourceId, entry.targetId)
    if (own.size === 0) continue
    const deferredDone = steps.some((s) => s.kind === 'deferred_update' && s.object === object && s.status === 'succeeded')
    const deferred = new Set(manifest.deferredFields)
    ctx.idMap ??= await openWorkingIdMap(ctx)
    const idMap = ctx.idMap
    const entries: LookupSidecarEntry[] = []
    for (const p of await readPending(ctx.ws, object)) {
      const targetId = own.get(p.sourceId)
      if (targetId === undefined) continue
      const fields: Record<string, string> = {}
      for (const field of manifest.inPlanFields) {
        const src = p.srcLookups[field] ?? ''
        if (src.trim() === '') continue
        if (idMap.lookup(src) === null || (deferred.has(field) && !deferredDone)) fields[field] = src
      }
      if (Object.keys(fields).length > 0) entries.push({ sourceId: p.sourceId, targetId, fields })
    }
    if (entries.length > 0) await writeSidecar(ctx.ws, object, entries)
  }
}

/** Removes the fields a second-pass update set from the family sidecars, so no later Retry_Run sets them again. */
async function pruneFamilySidecars(ctx: RunContext, object: string, applied: ReadonlyMap<string, readonly string[]>): Promise<void> {
  if (applied.size === 0) return
  for (const runId of ctx.prepared?.familyRunIds ?? []) {
    const ws = sidecarWorkspace(ctx, runId)
    const entries = await readSidecar(ws, object)
    if (entries.length === 0) continue
    let changed = false
    const kept: LookupSidecarEntry[] = []
    for (const entry of entries) {
      const fields = applied.get(entry.sourceId)
      if (fields === undefined) {
        kept.push(entry)
        continue
      }
      const rest = Object.fromEntries(Object.entries(entry.fields).filter(([f]) => !fields.includes(f)))
      if (Object.keys(rest).length !== Object.keys(entry.fields).length) changed = true
      if (Object.keys(rest).length > 0) kept.push({ ...entry, fields: rest })
    }
    if (changed) await writeSidecar(ws, object, kept)
  }
}

/** The records file a load transforms: the export, or for a Retry_Run the rows taken from Error_Files. */
function recordsFileOf(object: string): string {
  return `export/${object}.csv`
}

/**
 * Copies the rows a Retry_Run loads from the parent run's load Error_Files
 * into `export/<object>.csv` (R10.6). The file keeps the Error_File columns
 * after `od:sourceId`, renamed `Id`, so it holds masked values and `src:`
 * columns only. Returns the objects with rows, in Load_Order.
 */
async function writeRetryRows(ctx: RunContext, loadOrder: readonly string[]): Promise<string[]> {
  const { run } = ctx
  const { storage } = ctx.deps
  if (run.parentRunId === null) throw new RunFailure('A Retry_Run needs the run whose rows it retries.')
  const parentWs = migrationWorkspace(run.parentRunId, path.dirname(ctx.ws.root))
  type Candidate = { object: string; stepKind: StepKind; outcome: ErrorRowOutcome; sourceId: string; record: Record<string, string> }
  const candidates: Candidate[] = []
  for (const step of await storage.runSteps.list(run.parentRunId)) {
    if (step.kind !== 'load' || step.errorFile === null) continue
    const object = assertSafeName(step.object)
    for await (const record of readRecords(parentWs, step.errorFile)) {
      const sourceId = cell(record, ERROR_SOURCE_ID_COLUMN)
      const outcome = cell(record, ERROR_OUTCOME_COLUMN)
      // A row that was never paired with its source row cannot be retried.
      if (sourceId === '' || (outcome !== 'failed' && outcome !== 'unprocessed')) continue
      candidates.push({ object, stepKind: step.kind, outcome, sourceId, record })
    }
  }
  const set = retrySet(candidates)
  const objects: string[] = []
  for (const object of loadOrder) {
    const only = run.onlySourceIds === null ? null : new Set(run.onlySourceIds[object] ?? [])
    const rows = (set.get(object) ?? []).filter((c) => only === null || only.has(c.sourceId))
    if (rows.length === 0) continue
    const columns = Object.keys(rows[0].record).filter((k) => !k.startsWith('od:'))
    const table = [['Id', ...columns], ...rows.map((c) => [c.sourceId, ...columns.map((k) => c.record[k] ?? '')])]
    await writeWorkspaceFile(ctx.ws, recordsFileOf(object), stringifyCsv(table))
    objects.push(object)
  }
  if (objects.length === 0) throw new RunFailure(NOTHING_TO_RETRY_MESSAGE)
  return objects
}

// ---------------------------------------------------------------------------
// export

type JobResult =
  | { state: 'done' }
  | { state: 'failed'; message: string }
  | { state: 'not_started' }
  | { state: 'detached' }

function fromWait(outcome: WaitOutcome): JobResult {
  if (outcome.state === 'done') return { state: 'done' }
  if (outcome.state === 'failed') return { state: 'failed', message: outcome.message }
  return { state: 'detached' }
}

/** Runs `worker` over `items`, at most `limit` at a time, in order. */
async function pool<T>(items: readonly T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  const runners = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) await worker(items[next++])
  })
  await Promise.all(runners)
}

function findJob(step: RunStep, op: JobRef['op'], chunk: number): JobRef | undefined {
  return step.jobs.find((j) => j.op === op && j.chunk === chunk)
}

async function exportStage(ctx: RunContext): Promise<StageOutcome> {
  const prepared = ctx.prepared!
  const { storage } = ctx.deps
  const steps = (await listSteps(ctx)).filter((s) => s.kind === 'export')
  const byObject = new Map(steps.map((s) => [s.object, s]))
  if (steps.some((s) => s.status === 'failed')) return 'finish'

  for (const step of steps) if (step.status === 'pending') await storage.runSteps.update(step.id, { status: 'running' })

  let stopping = false
  let detached = false
  const done = new Set<string>()
  const specs = prepared.exports.filter((spec) => {
    const step = byObject.get(spec.object)
    return step !== undefined && !isFinalStep(step)
  })
  await pool(specs, ctx.deps.maxConcurrentExports, async (spec) => {
    const step = byObject.get(spec.object)!
    const result = await runExportJob(ctx, step, spec, () => stopping)
    if (result.state === 'done') done.add(`${spec.object}\u0000${spec.chunk}`)
    else if (result.state === 'failed') {
      stopping = true
      await storage.runSteps.update(step.id, { status: 'failed', errorMessage: result.message })
    } else if (result.state === 'detached') {
      detached = true
      stopping = true
    }
  })
  if (detached) return 'detached'

  await restrictWorkspaceModes(ctx.ws)
  let failed = false
  for (const step of await listSteps(ctx)) {
    if (step.kind !== 'export') continue
    if (step.status === 'failed') {
      failed = true
      continue
    }
    if (isFinalStep(step)) continue
    const mine = prepared.exports.filter((s) => s.object === step.object)
    if (mine.every((s) => done.has(`${s.object}\u0000${s.chunk}`))) {
      // A Retry_Run has no records export; its rows were written in prepare.
      const exported = (prepared.retryObjects ?? [step.object]).includes(step.object)
        ? await countRecords(ctx.ws, recordsFileOf(step.object))
        : 0
      await storage.runSteps.update(step.id, { status: 'succeeded', counts: { ...step.counts, exported } })
    }
    // Steps with jobs that never started are marked skipped by finish.
  }
  if (failed || stopping || (await cancelRequested(ctx))) return 'finish'
  return 'next'
}

async function runExportJob(ctx: RunContext, step: RunStep, spec: ExportSpec, stopping: () => boolean): Promise<JobResult> {
  const { storage, gateway, waiter } = ctx.deps
  const org = spec.side === 'source' ? ctx.sourceOrg : ctx.targetOrg
  const fresh = (await storage.runSteps.get(step.id)) ?? step
  let job = findJob(fresh, 'export', spec.chunk)
  if (job?.state === 'done') return { state: 'done' }
  if (job?.state === 'failed') return { state: 'failed', message: fresh.errorMessage ?? 'The export failed.' }
  if (!job) {
    if (stopping() || (await cancelRequested(ctx))) return { state: 'not_started' }
    if (!ctx.deps.shouldContinue()) return { state: 'detached' }
    try {
      const outputFile = await workspacePath(ctx.ws, spec.file)
      const { jobId } = await gateway.startExport({ org, query: spec.query, outputFile })
      const ref = { jobId, op: 'export' as const, org, chunk: spec.chunk }
      await waiter.recordStepJob(step.id, ref)
      job = { ...ref, state: 'running' }
    } catch (error) {
      return { state: 'failed', message: errorMessage(error) }
    }
  }
  return fromWait(await waiter.waitStepJob(step.id, job))
}

// ---------------------------------------------------------------------------
// Working ID_Map

export type WorkingIdMap = {
  /** The target id of `sourceId`, from a valid stored entry or from this run. */
  lookup(sourceId: string): string | null
  add(entries: readonly { sourceId: string; targetId: string }[]): Promise<void>
  close(): void
}

/**
 * Opens a new `index.db` and seeds it: the entries this run wrote, plus, for
 * each seed object, the stored entries whose target id the target-id export
 * still lists (R11.3). Rolled-back entries are never returned by storage.
 */
async function openWorkingIdMap(ctx: RunContext): Promise<WorkingIdMap> {
  const prepared = ctx.prepared!
  const { storage } = ctx.deps
  const { run } = ctx
  const index = await ctx.deps.openScratchIndex(await workspacePath(ctx.ws, INDEX_FILE))
  const invalid = new Set<string>()
  try {
    const seeds = new Set(prepared.seedObjects)
    const ownTargets: string[] = []
    for (const object of prepared.loadOrder) {
      const scope = { mode: run.mode, sourceOrgId: run.sourceOrgId, targetOrgId: run.targetOrgId, object }
      const seed = seeds.has(object)
      const entries = async function* () {
        for await (const entry of storage.idMap.forObject(scope)) {
          const own = entry.runId === run.id
          if (!own && !seed) continue
          if (own) ownTargets.push(entry.targetId)
          yield { sourceId: entry.sourceId, targetId: entry.targetId }
        }
      }
      await index.insertMap(entries())
    }
    await index.addIds('target', ownTargets)
    const ws = ctx.ws
    for (const spec of prepared.exports) {
      if (spec.purpose !== 'target_ids') continue
      const ids = async function* () {
        for await (const record of readRecords(ws, spec.file)) yield cell(record, 'Id')
      }
      await index.addIds('target', ids())
    }
    for (const entry of index.mapEntriesMissingFrom('target')) invalid.add(entry.sourceId)
  } catch (error) {
    index.close()
    throw error
  }
  return {
    lookup(sourceId) {
      if (sourceId === '' || invalid.has(sourceId)) return null
      return index.lookupMap(sourceId)
    },
    async add(entries) {
      if (entries.length === 0) return
      await index.insertMap(entries)
      for (const e of entries) invalid.delete(e.sourceId)
    },
    close() {
      index.close()
    },
  }
}

// ---------------------------------------------------------------------------
// Ingest chunks (loads and second-pass updates)

type ChunkRun = {
  op: IngestOp
  sobject: string
  externalId?: string
  chunks: readonly ChunkRef[]
  /** Relative folder for result files and markers. */
  resultsDir: string
  process: (chunk: ChunkRef, files: IngestResultFiles) => Promise<{ counts: ChunkCounts; errorRows: string[][] }>
}

type ChunkRunResult = {
  state: 'done' | 'failed' | 'canceled' | 'detached'
  message?: string
  markers: ChunkMarker[]
}

/** Runs the chunks of one step one after another (R8.3), resuming stored jobs and markers. */
async function runIngestChunks(ctx: RunContext, step: RunStep, spec: ChunkRun): Promise<ChunkRunResult> {
  const { storage, gateway, waiter } = ctx.deps
  const markers: ChunkMarker[] = []
  for (const chunk of spec.chunks) {
    const markerFile = `${spec.resultsDir}/${chunk.index}.json`
    const marker = await readJson<ChunkMarker>(ctx.ws, markerFile)
    if (marker) {
      markers.push(marker)
      continue
    }
    const fresh = (await storage.runSteps.get(step.id)) ?? step
    let job = findJob(fresh, spec.op, chunk.index)
    if (job?.state === 'failed') return { state: 'failed', message: fresh.errorMessage ?? 'The Load_Job failed.', markers }
    if (!job) {
      if (await cancelRequested(ctx)) return { state: 'canceled', markers }
      if (!ctx.deps.shouldContinue()) return { state: 'detached', markers }
      try {
        const file = await workspacePath(ctx.ws, chunk.file)
        const { jobId } = await gateway.startIngest({
          org: ctx.targetOrg,
          sobject: spec.sobject,
          file,
          op: spec.op,
          ...(spec.externalId ? { externalId: spec.externalId } : {}),
        })
        const ref = { jobId, op: spec.op, org: ctx.targetOrg, chunk: chunk.index }
        await waiter.recordStepJob(step.id, ref)
        job = { ...ref, state: 'running' }
      } catch (error) {
        return { state: 'failed', message: errorMessage(error), markers }
      }
    }
    if (job.state !== 'done') {
      const outcome = fromWait(await waiter.waitStepJob(step.id, job))
      if (outcome.state === 'failed') return { state: 'failed', message: outcome.message, markers }
      if (outcome.state !== 'done') return { state: 'detached', markers }
    }
    const dir = await workspacePath(ctx.ws, spec.resultsDir, String(chunk.index))
    const files = await gateway.ingestResults({ org: ctx.targetOrg, jobId: job.jobId, dir })
    await restrictWorkspaceModes(ctx.ws)
    const { counts, errorRows } = await spec.process(chunk, files)
    let errorPart: string | null = null
    if (errorRows.length > 0) {
      errorPart = `${spec.resultsDir}/${chunk.index}.errors.csv`
      await writeWorkspaceFile(ctx.ws, errorPart, stringifyCsv(errorRows))
    }
    const done: ChunkMarker = { counts, errorPart }
    await writeJson(ctx.ws, markerFile, done)
    markers.push(done)
  }
  return { state: 'done', markers }
}

function addCounts(into: ChunkCounts, add: ChunkCounts): void {
  into.processed += add.processed
  into.succeeded += add.succeeded
  into.failed += add.failed
  into.unprocessed += add.unprocessed
  into.unmapped += add.unmapped
  if (add.alreadyDeleted) into.alreadyDeleted = (into.alreadyDeleted ?? 0) + add.alreadyDeleted
}

const zeroCounts = (): ChunkCounts => ({ processed: 0, succeeded: 0, failed: 0, unprocessed: 0, unmapped: 0 })

/** Joins the step's error parts under one header into `errors/<seq>-<object>-<kind>.csv`. */
async function writeErrorFile(ctx: RunContext, step: RunStep, header: string[], parts: (string | null)[]): Promise<string | null> {
  const files = parts.filter((p): p is string => p !== null)
  if (files.length === 0) return null
  let text = stringifyCsv([header])
  for (const part of files) text += await readFile(await assertInWorkspace(ctx.ws, part), 'utf8')
  const rel = `${ERRORS_DIR}/${String(step.seq).padStart(3, '0')}-${step.object}-${step.kind}.csv`
  await writeWorkspaceFile(ctx.ws, rel, text)
  return rel
}

/** Stores a step's counts and Error_File after its chunks ran, and returns what the stage does next. */
async function settleChunkStep(
  ctx: RunContext,
  step: RunStep,
  result: ChunkRunResult,
  base: StepCounts,
  errorHeader: string[],
  extraParts: (string | null)[],
  total: number,
): Promise<'next' | 'finish' | 'detached'> {
  if (result.state === 'detached') return 'detached'
  const sum = zeroCounts()
  for (const m of result.markers) addCounts(sum, m.counts)
  const counts: StepCounts = {
    ...base,
    processed: (base.processed ?? 0) + sum.processed,
    succeeded: sum.succeeded,
    failed: (base.failed ?? 0) + sum.failed,
    unprocessed: sum.unprocessed,
    unmapped: sum.unmapped,
  }
  if (sum.alreadyDeleted) counts.alreadyDeleted = sum.alreadyDeleted
  const errorFile = await writeErrorFile(ctx, step, errorHeader, [...extraParts, ...result.markers.map((m) => m.errorPart)])
  const { storage } = ctx.deps
  if (result.state === 'failed') {
    await storage.runSteps.update(step.id, { status: 'failed', errorMessage: result.message ?? 'The Load_Job failed.', counts, errorFile })
    return 'finish'
  }
  if (result.state === 'canceled') {
    await storage.runSteps.update(step.id, {
      status: 'skipped',
      errorMessage: `Canceled after ${result.markers.length} of ${total} Load_Jobs.`,
      counts,
      errorFile,
    })
    return 'finish'
  }
  await storage.runSteps.update(step.id, { status: 'succeeded', counts, errorFile })
  return 'next'
}

function errorRow(sourceId: string, outcome: 'failed' | 'unprocessed', message: string, values: readonly string[], lookups: readonly string[]): string[] {
  return [sourceId, outcome, message, ...values, ...lookups]
}

// ---------------------------------------------------------------------------
// load

async function loadStage(ctx: RunContext): Promise<StageOutcome> {
  const prepared = ctx.prepared!
  ctx.idMap ??= await openWorkingIdMap(ctx)
  const steps = await listSteps(ctx)
  for (const object of prepared.loadOrder) {
    const step = steps.find((s) => s.kind === 'load' && s.object === object)
    if (!step) continue
    if (step.status === 'failed') return 'finish'
    if (isFinalStep(step)) continue
    if (step.status === 'pending' && (await cancelRequested(ctx))) return 'finish'
    const outcome = await loadObject(ctx, step)
    if (outcome !== 'next') return outcome
  }
  return 'next'
}

function srcFieldsOf(manifest: Pick<LoadManifest, 'inPlanFields' | 'srcFields'>): string[] {
  return manifest.srcFields ?? manifest.inPlanFields
}

function loadErrorHeader(manifest: Pick<LoadManifest, 'header' | 'inPlanFields' | 'srcFields'>): string[] {
  return [
    ERROR_SOURCE_ID_COLUMN,
    ERROR_OUTCOME_COLUMN,
    ERROR_MESSAGE_COLUMN,
    ...manifest.header,
    ...srcFieldsOf(manifest).map((f) => `${SOURCE_LOOKUP_PREFIX}${f}`),
  ]
}

/** Step counts of a load step from its manifest: skipped rows, transform failures, and match fallbacks. */
function manifestCounts(manifest: LoadManifest): StepCounts {
  const counts: StepCounts = { skipped: manifest.skipped, failed: manifest.transformFailed, processed: manifest.transformFailed }
  if (manifest.lookupBlanked) counts.lookupBlanked = manifest.lookupBlanked
  if (manifest.lookupFailed) counts.lookupFailed = manifest.lookupFailed
  return counts
}

async function loadObject(ctx: RunContext, step: RunStep): Promise<StageOutcome> {
  const { storage } = ctx.deps
  if (step.status === 'pending') step = await storage.runSteps.update(step.id, { status: 'running' })
  const object = assertSafeName(step.object)
  const po = planObject(ctx, object)

  let manifest: LoadManifest
  try {
    manifest = (await readJson<LoadManifest>(ctx.ws, `transformed/${object}/manifest.json`)) ?? (await transformObject(ctx, po))
  } catch (error) {
    if (!(error instanceof RunFailure)) throw error
    await storage.runSteps.update(step.id, { status: 'failed', errorMessage: error.message })
    return 'finish'
  }

  const pendings = await readPending(ctx.ws, object)
  const result = await runIngestChunks(ctx, step, {
    op: po.operation.kind,
    sobject: object,
    ...(po.operation.kind === 'upsert' ? { externalId: po.operation.externalIdField } : {}),
    chunks: manifest.chunks,
    resultsDir: `results/${object}/load`,
    process: (chunk, files) => processLoadResults(ctx, object, manifest, pendings, chunk, files),
  })
  return settleChunkStep(
    ctx,
    step,
    result,
    manifestCounts(manifest),
    loadErrorHeader(manifest),
    [manifest.errorPart],
    manifest.chunks.length,
  )
}

/** Match maps of the object's match-by-field Lookup_Rules, from the match exports (R4.5, R4.6). */
async function buildMatchMaps(ctx: RunContext, po: PlanObject): Promise<Record<string, MatchMap>> {
  const prepared = ctx.prepared!
  const maps: Record<string, MatchMap> = {}
  const specs = prepared.exports.filter((s) => s.object === po.object && s.purpose === 'match')
  const fields = [...new Set(specs.map((s) => s.match!.field))]
  for (const field of fields) {
    const rule = po.lookupRules[field]
    if (rule?.kind !== 'match') continue
    const source: MatchRecord[] = []
    const target: MatchRecord[] = []
    for (const spec of specs) {
      if (spec.match!.field !== field) continue
      const into = spec.side === 'source' ? source : target
      for await (const record of readRecords(ctx.ws, spec.file)) {
        const value = cell(record, spec.match!.matchField)
        into.push({ id: cell(record, 'Id'), value: value === '' ? null : value, object: spec.match!.referencedObject })
      }
    }
    maps[field] = buildMatchMap(rule, source, target)
  }
  return maps
}

/**
 * Transforms the exported rows of `po` once and writes the chunk files, the
 * pending records, the transform Error_File rows, and the manifest (last).
 */
/** Selected fields that are loaded, and the ones left out with the reason (R2.5, R2.6). */
function loadableFields(
  po: PlanObject,
  describe: PreparedRun['describes'][string],
): { fields: string[]; excluded: NonNullable<LoadManifest['excludedFields']> } {
  const selection = new Map(fieldSelection(describe.source, describe.target).map((e) => [e.name.toLowerCase(), e]))
  const fields: string[] = []
  const excluded: NonNullable<LoadManifest['excludedFields']> = []
  for (const field of po.fields) {
    const entry = selection.get(field.toLowerCase())
    if (entry === undefined) {
      excluded.push({ field, status: 'source_only', reason: 'The field is not in the Field_Describe of either org.' })
    } else if (entry.status === 'selectable') fields.push(field)
    else excluded.push({ field, status: entry.status, reason: entry.reason ?? 'The field cannot be loaded.' })
  }
  return { fields, excluded }
}

/** The fields a transform failure names (each reason starts with `<field>:`), or `''` when none does. */
function failureFields(tctx: TransformContext, reasons: readonly string[]): Set<string> {
  const out = new Set<string>()
  for (const reason of reasons) {
    const at = reason.indexOf(':')
    const field = at > 0 ? reason.slice(0, at) : ''
    out.add(tctx.header.includes(field) ? field : '')
  }
  return out
}

/**
 * Transforms the rows of `po` once and writes the chunk files, the pending
 * records, the transform Error_File rows, and the manifest (last).
 *
 * The rows come from the export, or for a Retry_Run from the rows copied out
 * of the parent's Error_Files. Retried rows are already masked, so masking
 * is skipped, and their lookups are read from the `src:` columns.
 */
async function transformObject(ctx: RunContext, po: PlanObject): Promise<LoadManifest> {
  const prepared = ctx.prepared!
  const idMap = ctx.idMap!
  const object = po.object
  const describe = prepared.describes[object]
  const retry = ctx.run.kind === 'retry'
  const { fields, excluded } = loadableFields(po, describe)
  const matchMaps = await buildMatchMaps(ctx, po)
  const tctx = buildTransformContext({
    object,
    fields,
    targetFields: describe.target,
    maskingRules: retry ? {} : po.maskingRules,
    lookupRules: po.lookupRules,
    matchMaps,
    edges: prepared.edges,
    deferred: prepared.deferred,
    skipMigrated: prepared.skipMigrated,
    idMap: (_object, sourceId) => idMap.lookup(sourceId),
    random: ctx.deps.random,
  })
  if (tctx.header.length === 0) throw new RunFailure(`The plan selects no fields of ${object} to load.`)

  // Match-by-field External_Lookups keep their source id in a `src:` column, so a retry can match them again.
  const matchRules = new Map<string, Extract<PlanObject['lookupRules'][string], { kind: 'match' }>>()
  for (const field of tctx.header) {
    const rule = Object.hasOwn(po.lookupRules, field) ? po.lookupRules[field] : undefined
    if (rule?.kind === 'match' && !tctx.inPlan.has(field)) matchRules.set(field, rule)
  }
  const srcFields = tctx.header.filter((f) => tctx.inPlan.has(f) || matchRules.has(f))

  const only = ctx.run.onlySourceIds === null ? null : new Set(ctx.run.onlySourceIds[object] ?? [])
  const rows: string[][] = []
  const pending: PendingRecord[] = []
  const errors: string[][] = []
  const lookupByField: Record<string, { blanked: number; failed: number }> = {}
  const failuresByField: Record<string, number> = {}
  let skipped = 0
  let lookupBlanked = 0
  let lookupFailed = 0
  for await (const raw of readRecords(ctx.ws, recordsFileOf(object))) {
    // Read columns by the plan's spelling of each field.
    const row: Record<string, string> = { Id: cell(raw, 'Id') }
    for (const field of tctx.header) {
      const src = `${SOURCE_LOOKUP_PREFIX}${field}`
      row[field] = retry && srcFields.includes(field) && Object.hasOwn(raw, src) ? raw[src] : cell(raw, field)
    }
    if (only !== null && !only.has(row.Id)) continue
    const result = transformRow(tctx, row)
    if (result.status === 'skipped') {
      skipped++
      continue
    }

    // Match-by-field fallbacks (R4.6, R6.2).
    let rowBlanked = false
    let rowFailed = false
    for (const [field, rule] of matchRules) {
      const value = row[field]
      if (value.trim() === '' || matchMaps[field]?.map.has(value)) continue
      const by = (lookupByField[field] ??= { blanked: 0, failed: 0 })
      if (rule.fallback === 'fail') {
        by.failed++
        rowFailed = true
      } else {
        by.blanked++
        rowBlanked = true
      }
    }
    if (rowBlanked) lookupBlanked++
    if (rowFailed) lookupFailed++

    const srcLookups = result.status === 'ok' ? result.pending.srcLookups : result.srcLookups
    for (const field of matchRules.keys()) srcLookups[field] = row[field]
    if (result.status === 'failed') {
      for (const field of failureFields(tctx, result.reasons)) failuresByField[field] = (failuresByField[field] ?? 0) + 1
      errors.push(
        errorRow(
          result.sourceId,
          'failed',
          result.reasons.join(' '),
          result.values,
          srcFields.map((f) => srcLookups[f] ?? ''),
        ),
      )
    } else {
      rows.push(result.values)
      pending.push(result.pending)
    }
  }

  const chunked = chunkRows(tctx.header, rows, { maxBytes: ctx.deps.maxChunkBytes })
  if (!chunked.ok) {
    const first = chunked.oversized[0]
    throw new RunFailure(
      `The row of source record ${pending[first.row]?.sourceId ?? '(unknown)'} of ${object} is ${first.bytes} bytes, ` +
        `more than the ${chunked.maxBytes} bytes a Load_Job file may hold.`,
    )
  }
  const chunks: ChunkRef[] = []
  for (const chunk of chunked.chunks) {
    const file = `transformed/${object}/chunk-${chunk.index}.csv`
    await writeWorkspaceFile(ctx.ws, file, chunkToCsv(chunk))
    chunks.push({ index: chunk.index, startRow: chunk.startRow, rows: chunk.rows.length, file })
  }
  await writeWorkspaceFile(ctx.ws, `pending/${object}.jsonl`, pending.map((p) => `${JSON.stringify(p)}\n`).join(''))
  let errorPart: string | null = null
  if (errors.length > 0) {
    errorPart = `results/${object}/load/transform.errors.csv`
    await writeWorkspaceFile(ctx.ws, errorPart, stringifyCsv(errors))
  }
  const manifest: LoadManifest = {
    header: [...tctx.header],
    types: [...tctx.types],
    inPlanFields: [...tctx.inPlanFields],
    deferredFields: [...tctx.deferredFields],
    chunks,
    skipped,
    transformFailed: errors.length,
    errorPart,
    srcFields,
    lookupBlanked,
    lookupFailed,
    lookupByField,
    failuresByField,
    excludedFields: excluded,
  }
  await writeJson(ctx.ws, `transformed/${object}/manifest.json`, manifest)
  return manifest
}

/** Pairs one Load_Job's result rows with its source rows and stores the ID_Map and Rollback data. */
async function processLoadResults(
  ctx: RunContext,
  object: string,
  manifest: LoadManifest,
  pendings: readonly PendingRecord[],
  chunk: ChunkRef,
  files: IngestResultFiles,
): Promise<{ counts: ChunkCounts; errorRows: string[][] }> {
  const { run } = ctx
  const slice = pendings.slice(chunk.startRow, chunk.startRow + chunk.rows)
  const bySource = new Map(slice.map((p, i) => [p.sourceId, { pending: p, row: i }]))
  const pairer = createPairer(slice)
  const counts = zeroCounts()
  const errorRows: string[][] = []
  const idEntries: IdMapPut[] = []
  const records: RunRecord[] = []
  const lookupsOf = (sourceId: string | null) => {
    const src = sourceId === null ? undefined : bySource.get(sourceId)?.pending.srcLookups
    return srcFieldsOf(manifest).map((f) => src?.[f] ?? '')
  }
  const fingerprint = (record: Record<string, string>) => {
    const values = manifest.header.map((h) => cell(record, h))
    return { values, exact: exactFingerprint(values), normalized: normalizedFingerprint(values, manifest.types) }
  }

  if (files.success) {
    for await (const record of readRecords(ctx.ws, files.success)) {
      const fp = fingerprint(record)
      const sourceId = pairer.pair(fp)
      const targetId = cell(record, 'sf__Id')
      counts.succeeded++
      if (targetId !== '') {
        records.push({ runId: run.id, object, targetId, created: cell(record, 'sf__Created').toLowerCase() === 'true' })
      }
      if (sourceId === null || targetId === '') counts.unmapped++
      else {
        idEntries.push({
          mode: run.mode,
          sourceOrgId: run.sourceOrgId,
          targetOrgId: run.targetOrgId,
          object,
          sourceId,
          targetId,
          runId: run.id,
          origin: 'run',
        })
      }
    }
  }
  if (files.failed) {
    for await (const record of readRecords(ctx.ws, files.failed)) {
      const fp = fingerprint(record)
      const sourceId = pairer.pair(fp)
      counts.failed++
      errorRows.push(errorRow(sourceId ?? '', 'failed', cell(record, 'sf__Error'), fp.values, lookupsOf(sourceId)))
    }
  }
  if (files.unprocessed) {
    for await (const record of readRecords(ctx.ws, files.unprocessed)) {
      const fp = fingerprint(record)
      const sourceId = pairer.pair(fp)
      counts.unprocessed++
      errorRows.push(errorRow(sourceId ?? '', 'unprocessed', UNPROCESSED_MESSAGE, fp.values, lookupsOf(sourceId)))
    }
  }
  const remaining = pairer.remaining()
  if (remaining.length > 0) {
    const sent = parseCsv(await readFile(await assertInWorkspace(ctx.ws, chunk.file), 'utf8')).slice(1)
    for (const sourceId of remaining) {
      const at = bySource.get(sourceId)?.row ?? -1
      counts.unprocessed++
      errorRows.push(errorRow(sourceId, 'unprocessed', NO_RESULT_MESSAGE, sent[at] ?? [], lookupsOf(sourceId)))
    }
  }
  counts.processed = counts.succeeded + counts.failed

  await ctx.deps.storage.idMap.putMany(idEntries)
  await ctx.deps.storage.runRecords.putMany(records)
  await ctx.idMap!.add(idEntries)
  return { counts, errorRows }
}

// ---------------------------------------------------------------------------
// deferred

async function deferredStage(ctx: RunContext): Promise<StageOutcome> {
  const prepared = ctx.prepared!
  ctx.idMap ??= await openWorkingIdMap(ctx)
  const { storage } = ctx.deps
  const steps = await listSteps(ctx)
  for (const object of prepared.loadOrder) {
    const step = steps.find((s) => s.kind === 'deferred_update' && s.object === object)
    if (!step) continue
    if (step.status === 'failed') return 'finish'
    if (isFinalStep(step)) continue
    const load = steps.find((s) => s.kind === 'load' && s.object === object)
    const family = prepared.familyLookupObjects?.includes(object) ?? false
    if (load?.status !== 'succeeded' && !family) {
      await storage.runSteps.update(step.id, { status: 'skipped', errorMessage: 'Not run: the records of this object were not loaded.' })
      continue
    }
    if (step.status === 'pending' && (await cancelRequested(ctx))) return 'finish'
    const outcome = await deferredObject(ctx, step)
    if (outcome !== 'next') return outcome
  }
  return 'next'
}

async function deferredObject(ctx: RunContext, step: RunStep): Promise<StageOutcome> {
  const { storage } = ctx.deps
  if (step.status === 'pending') step = await storage.runSteps.update(step.id, { status: 'running' })
  const object = assertSafeName(step.object)

  const manifestFile = `transformed/${object}/deferred.json`
  let manifest = await readJson<DeferredManifest>(ctx.ws, manifestFile)
  if (!manifest) {
    const prepared = ctx.prepared!
    const loadStep = (await listSteps(ctx)).find((s) => s.kind === 'load' && s.object === object)
    const idMap = ctx.idMap!
    // The run's own records: their Deferred_Lookups (R9.1, R9.2).
    const byRecord = new Map<string, Record<string, string>>()
    const fields: string[] = []
    if (loadStep?.status === 'succeeded') {
      const load = await readJson<LoadManifest>(ctx.ws, `transformed/${object}/manifest.json`)
      if (!load) throw new RunFailure(`The load data of ${object} is missing from the Migration_Workspace.`)
      fields.push(...load.deferredFields)
      for (const p of await readPending(ctx.ws, object)) {
        if (load.deferredFields.length === 0) break
        byRecord.set(p.sourceId, Object.fromEntries(load.deferredFields.map((f) => [f, p.srcLookups[f] ?? ''])))
      }
    }
    // A Retry_Run's family records: the lookups their sidecars list as still blank (R10.6).
    const familySources = new Set<string>()
    if (prepared.familyLookupObjects?.includes(object)) {
      const allowed = familyLookupFields(prepared, object)
      for (const runId of prepared.familyRunIds ?? []) {
        for (const entry of await readSidecar(sidecarWorkspace(ctx, runId), object)) {
          if (byRecord.has(entry.sourceId) && !familySources.has(entry.sourceId)) continue
          const kept = Object.entries(entry.fields).filter(([f]) => allowed.has(f))
          if (kept.length === 0) continue
          const merged = byRecord.get(entry.sourceId) ?? {}
          for (const [f, src] of kept) {
            merged[f] = src
            if (!fields.includes(f)) fields.push(f)
          }
          byRecord.set(entry.sourceId, merged)
          familySources.add(entry.sourceId)
        }
      }
    }
    // The record's own source id must still map, so records rolled back or deleted are left out (R11.3).
    const updates = deferredUpdateSet(
      [...byRecord].map(([sourceId, deferred]) => ({ sourceId, deferred })),
      (sourceId) => idMap.lookup(sourceId) ?? undefined,
    )
    const familyFields: Record<string, string[]> = {}
    for (const u of updates) if (familySources.has(u.sourceId)) familyFields[u.sourceId] = Object.keys(u.fields)
    const header = ['Id', ...fields]
    const rows = updates.map((u) => [u.targetId, ...fields.map((f) => u.fields[f] ?? '')])
    const chunked = chunkRows(header, rows, { maxBytes: ctx.deps.maxChunkBytes })
    // An update row holds only ids, so it always fits.
    if (!chunked.ok) throw new RunFailure(`A second-pass update row of ${object} is larger than a Load_Job file may hold.`)
    const chunks: ChunkRef[] = []
    for (const chunk of chunked.chunks) {
      const file = `transformed/${object}/deferred-${chunk.index}.csv`
      await writeWorkspaceFile(ctx.ws, file, chunkToCsv(chunk))
      chunks.push({ index: chunk.index, startRow: chunk.startRow, rows: chunk.rows.length, file })
    }
    manifest = { header, chunks, sources: Object.fromEntries(updates.map((u) => [u.targetId, u.sourceId])) }
    if (Object.keys(familyFields).length > 0) manifest.familyFields = familyFields
    await writeJson(ctx.ws, manifestFile, manifest)
  }

  const m = manifest
  const result = await runIngestChunks(ctx, step, {
    op: 'update',
    sobject: object,
    chunks: m.chunks,
    resultsDir: `results/${object}/deferred`,
    process: (chunk, files) => processUpdateResults(ctx, object, m, chunk, files),
  })
  return settleChunkStep(
    ctx,
    step,
    result,
    {},
    [ERROR_SOURCE_ID_COLUMN, ERROR_OUTCOME_COLUMN, ERROR_MESSAGE_COLUMN, ...m.header],
    [],
    m.chunks.length,
  )
}

/** Counts one second-pass job's results; failed rows keep the record already loaded (R9.3). */
async function processUpdateResults(
  ctx: RunContext,
  object: string,
  manifest: DeferredManifest,
  chunk: ChunkRef,
  files: IngestResultFiles,
): Promise<{ counts: ChunkCounts; errorRows: string[][] }> {
  const counts = zeroCounts()
  const errorRows: string[][] = []
  const seen = new Set<string>()
  const id15 = (id: string) => id.slice(0, 15)
  const sourceOf = new Map(Object.entries(manifest.sources).map(([t, s]) => [id15(t), s]))
  const read = async (file: string | null, handle: (record: Record<string, string>, targetId: string) => void) => {
    if (!file) return
    for await (const record of readRecords(ctx.ws, file)) {
      const targetId = cell(record, 'Id') || cell(record, 'sf__Id')
      seen.add(id15(targetId))
      handle(record, targetId)
    }
  }
  const values = (record: Record<string, string>) => manifest.header.map((h) => cell(record, h))
  const familyFields = manifest.familyFields ?? {}
  const applied = new Map<string, string[]>()
  await read(files.success, (_record, targetId) => {
    counts.succeeded++
    const sourceId = sourceOf.get(id15(targetId))
    if (sourceId !== undefined && Object.hasOwn(familyFields, sourceId)) applied.set(sourceId, familyFields[sourceId])
  })
  // Before the chunk's marker is written, so a restart that processes the chunk again prunes again.
  await pruneFamilySidecars(ctx, object, applied)
  await read(files.failed, (record, targetId) => {
    counts.failed++
    errorRows.push(errorRow(sourceOf.get(id15(targetId)) ?? '', 'failed', cell(record, 'sf__Error'), values(record), []))
  })
  await read(files.unprocessed, (record, targetId) => {
    counts.unprocessed++
    errorRows.push(errorRow(sourceOf.get(id15(targetId)) ?? '', 'unprocessed', UNPROCESSED_MESSAGE, values(record), []))
  })
  const sent = parseCsv(await readFile(await assertInWorkspace(ctx.ws, chunk.file), 'utf8')).slice(1)
  for (const row of sent) {
    if (seen.has(id15(row[0] ?? ''))) continue
    counts.unprocessed++
    errorRows.push(errorRow(sourceOf.get(id15(row[0] ?? '')) ?? '', 'unprocessed', NO_RESULT_MESSAGE, row, []))
  }
  counts.processed = counts.succeeded + counts.failed
  return { counts, errorRows }
}

// ---------------------------------------------------------------------------
// transform-only (Dry_Run)

const PLACEHOLDER_BATCH = 1000

/** Row problems of one object's Dry_Run transform (R6.2, R6.4). Messages name fields, never values. */
function rowProblems(object: string, manifest: LoadManifest): DryRunProblem[] {
  const problems: DryRunProblem[] = []
  for (const [field, rows] of Object.entries(manifest.failuresByField ?? {})) {
    let message: string
    if (field === '') message = `${rows} rows would fail before loading.`
    else if (manifest.inPlanFields.includes(field)) {
      message = `${rows} rows reference a ${field} record that this run would not load and the ID_Map does not hold, and the field cannot be blank.`
    } else if (manifest.lookupByField && Object.hasOwn(manifest.lookupByField, field)) {
      message = `${rows} rows have a ${field} value that its Lookup_Rule cannot match, and the rule's fallback fails the row.`
    } else message = `${rows} rows would fail on ${field}.`
    problems.push({ object, field: field === '' ? null : field, message, rows, blocking: false })
  }
  for (const [field, counts] of Object.entries(manifest.lookupByField ?? {})) {
    if (counts.blanked === 0) continue
    problems.push({
      object,
      field,
      message: `${counts.blanked} rows would load ${field} blank because its Lookup_Rule cannot match the referenced record.`,
      rows: counts.blanked,
      blocking: false,
    })
  }
  return problems
}

/**
 * Transforms every object of a Dry_Run in Load_Order, as a load would, and
 * records what would load. No command runs against either org here (R6.1,
 * R6.6). Rows that would load get a placeholder target id in the working
 * ID_Map, so lookups to them from later objects resolve.
 */
async function transformOnlyStage(ctx: RunContext): Promise<StageOutcome> {
  const prepared = ctx.prepared!
  ctx.idMap ??= await openWorkingIdMap(ctx)
  const idMap = ctx.idMap
  const { storage } = ctx.deps
  const report = (await readJson<DryRunFile>(ctx.ws, DRY_RUN_FILE)) ?? { objects: {}, problems: [] }
  const steps = await listSteps(ctx)
  for (const object of prepared.loadOrder) {
    let step = steps.find((s) => s.kind === 'load' && s.object === object)
    if (!step || step.status === 'skipped' || step.status === 'failed') continue
    if (step.status === 'pending' && (await cancelRequested(ctx))) return 'finish'
    if (!ctx.deps.shouldContinue()) return 'detached'
    if (step.status === 'pending') step = await storage.runSteps.update(step.id, { status: 'running' })
    const po = planObject(ctx, assertSafeName(object))

    let manifest: LoadManifest
    try {
      manifest = (await readJson<LoadManifest>(ctx.ws, `transformed/${object}/manifest.json`)) ?? (await transformObject(ctx, po))
    } catch (error) {
      if (!(error instanceof RunFailure)) throw error
      // The report lists the failed step as a blocking problem; later objects are still checked.
      await storage.runSteps.update(step.id, { status: 'failed', errorMessage: error.message })
      continue
    }

    const pendings = await readPending(ctx.ws, object)
    for (let i = 0; i < pendings.length; i += PLACEHOLDER_BATCH) {
      await idMap.add(pendings.slice(i, i + PLACEHOLDER_BATCH).map((p) => ({ sourceId: p.sourceId, targetId: DRY_RUN_PLACEHOLDER_ID })))
    }
    if (isFinalStep(step)) continue

    report.objects[object] = { excludedFields: manifest.excludedFields ?? [], deferredFields: manifest.deferredFields }
    report.problems = [...report.problems.filter((p) => p.object !== object || p.blocking), ...rowProblems(object, manifest)]
    await writeJson(ctx.ws, DRY_RUN_FILE, report)

    const counts: StepCounts = {
      skipped: manifest.skipped,
      wouldLoad: pendings.length,
      wouldFail: manifest.transformFailed,
      loadJobs: manifest.chunks.length,
      lookupBlanked: manifest.lookupBlanked ?? 0,
      lookupFailed: manifest.lookupFailed ?? 0,
    }
    await storage.runSteps.update(step.id, { status: 'succeeded', counts })
  }
  return 'next'
}

// ---------------------------------------------------------------------------
// Rollback

const DELETE_ERROR_HEADER = [ERROR_SOURCE_ID_COLUMN, ERROR_OUTCOME_COLUMN, ERROR_MESSAGE_COLUMN, 'Id']

function isActiveRun(run: Pick<MigrationRun, 'status'>): boolean {
  return run.status === 'pending' || run.status === 'running'
}

/** Prepare of a Rollback: writes `rollback.json` and the delete files once, then one delete step per object. */
async function prepareRollbackStage(ctx: RunContext): Promise<StageOutcome> {
  await ensureWorkspace(ctx.ws, 'transformed', 'results', ERRORS_DIR)
  let file = await readJson<RollbackFile>(ctx.ws, ROLLBACK_FILE)
  if (!file) {
    if (await cancelRequested(ctx)) return 'finish'
    file = await buildRollback(ctx)
    await writeJson(ctx.ws, ROLLBACK_FILE, file)
  }
  const { storage } = ctx.deps
  if ((await listSteps(ctx)).length === 0) {
    await storage.runSteps.createMany(
      ctx.run.id,
      file.objects.map((o, seq) => ({
        seq,
        object: o.object,
        kind: 'delete' as const,
        // An object with only updated records has nothing to delete (R12.3).
        ...(o.chunks.length === 0 ? { status: 'succeeded' as const } : {}),
        counts: { updated: o.updated },
      })),
    )
  }
  return 'next'
}

async function buildRollback(ctx: RunContext): Promise<RollbackFile> {
  const { storage } = ctx.deps
  const { run } = ctx
  if (run.parentRunId === null) throw new RunFailure('A Rollback needs the run it rolls back.')
  const root = await storage.migrationRuns.get(run.parentRunId)
  if (!root) throw new RunFailure('The run to roll back no longer exists.')
  if (root.kind === 'dry_run' || root.kind === 'rollback') {
    throw new RunFailure('Only a Migration_Run, a Retry_Run, or a copy run can be rolled back.')
  }

  // The run and its Retry_Runs and copy runs (R12.2).
  const runs: MigrationRun[] = [root]
  for (let i = 0; i < runs.length; i++) {
    for (const child of await storage.migrationRuns.listChildren(runs[i].id)) {
      if (!runs.some((r) => r.id === child.id)) runs.push(child)
    }
  }
  const familyIds = runFamily(root.id, runs)
  const family = runs.filter((r) => familyIds.has(r.id))
  if (family.some(isActiveRun)) throw new RunFailure('A run that this Rollback would undo is still running.')
  const now = nowOf(ctx).getTime()
  if (family.some((r) => r.finishedAt !== null && now - Date.parse(r.finishedAt) > RUN_RETENTION_MS)) {
    throw new RunFailure(ROLLBACK_EXPIRED_MESSAGE)
  }

  // Load_Order from the family's load steps, which are created in Load_Order.
  const loadOrder: string[] = []
  for (const r of family) {
    for (const step of await storage.runSteps.list(r.id)) {
      if (step.kind === 'load' && !loadOrder.includes(step.object)) loadOrder.push(step.object)
    }
  }
  const records: RunRecord[] = []
  for await (const record of storage.runRecords.forRuns([...familyIds])) records.push(record)
  const plan = rollbackPlan(records, loadOrder, familyIds)

  const objects: RollbackFile['objects'] = []
  for (const entry of plan.objects) {
    const object = assertSafeName(entry.object)
    const chunked = chunkRows(['Id'], entry.deleteIds.map((id) => [id]), { maxBytes: ctx.deps.maxChunkBytes })
    // A delete row holds one id, so it always fits.
    if (!chunked.ok) throw new RunFailure(`A delete row of ${object} is larger than a Load_Job file may hold.`)
    const chunks: ChunkRef[] = []
    for (const chunk of chunked.chunks) {
      const rel = `transformed/${object}/delete-${chunk.index}.csv`
      await writeWorkspaceFile(ctx.ws, rel, chunkToCsv(chunk))
      chunks.push({ index: chunk.index, startRow: chunk.startRow, rows: chunk.rows.length, file: rel })
    }
    objects.push({ object, chunks, inserted: entry.deleteIds.length, updated: entry.updatedCount })
  }
  return { objects }
}

/** Deletes the inserted records object by object, in reverse Load_Order (R12.2). */
async function deleteStage(ctx: RunContext): Promise<StageOutcome> {
  const file = await readJson<RollbackFile>(ctx.ws, ROLLBACK_FILE)
  if (!file) throw new RunFailure('The Rollback data is missing from the Migration_Workspace.')
  const steps = await listSteps(ctx)
  for (const entry of file.objects) {
    const step = steps.find((s) => s.kind === 'delete' && s.object === entry.object)
    if (!step) continue
    if (step.status === 'failed') return 'finish'
    if (isFinalStep(step)) continue
    if (step.status === 'pending' && (await cancelRequested(ctx))) return 'finish'
    const outcome = await deleteObject(ctx, step, entry)
    if (outcome !== 'next') return outcome
  }
  return 'next'
}

async function deleteObject(ctx: RunContext, step: RunStep, entry: RollbackFile['objects'][number]): Promise<StageOutcome> {
  const { storage } = ctx.deps
  if (step.status === 'pending') step = await storage.runSteps.update(step.id, { status: 'running' })
  const object = assertSafeName(step.object)
  const result = await runIngestChunks(ctx, step, {
    op: 'delete',
    sobject: object,
    chunks: entry.chunks,
    resultsDir: `results/${object}/delete`,
    process: (chunk, files) => processDeleteResults(ctx, object, chunk, files),
  })
  return settleChunkStep(ctx, step, result, { updated: entry.updated }, DELETE_ERROR_HEADER, [], entry.chunks.length)
}

/** Source ids of the active ID_Map entries whose target id is in `targetIds`, keyed by 15-character target id. */
async function sourceIdsOf(ctx: RunContext, object: string, targetIds: readonly string[]): Promise<Map<string, string>> {
  const { run } = ctx
  const wanted = new Set(targetIds.map((id) => id.slice(0, 15)))
  const out = new Map<string, string>()
  const scope = { mode: run.mode, sourceOrgId: run.sourceOrgId, targetOrgId: run.targetOrgId, object }
  for await (const entry of ctx.deps.storage.idMap.forObject(scope)) {
    const key = entry.targetId.slice(0, 15)
    if (wanted.has(key)) out.set(key, entry.sourceId)
  }
  return out
}

/**
 * Counts one delete job's results. Deleted and already deleted records are
 * marked rolled back in the ID_Map (R12.4, R12.5); other failures go to the
 * Error_File and keep their ID_Map entries active (R12.6).
 */
async function processDeleteResults(
  ctx: RunContext,
  object: string,
  chunk: ChunkRef,
  files: IngestResultFiles,
): Promise<{ counts: ChunkCounts; errorRows: string[][] }> {
  const { run } = ctx
  const counts: ChunkCounts = { ...zeroCounts(), alreadyDeleted: 0 }
  const sent = parseCsv(await readFile(await assertInWorkspace(ctx.ws, chunk.file), 'utf8'))
    .slice(1)
    .map((row) => row[0] ?? '')
    .filter((id) => id !== '')
  const sentBy15 = new Map(sent.map((id) => [id.slice(0, 15), id]))
  const seen = new Set<string>()
  const rolledBack: string[] = []
  const failures: { targetId: string; outcome: ErrorRowOutcome; message: string }[] = []
  const idOf = (record: Record<string, string>): string => {
    const raw = cell(record, 'Id') || cell(record, 'sf__Id')
    const key = raw.slice(0, 15)
    seen.add(key)
    return sentBy15.get(key) ?? raw
  }

  if (files.success) {
    for await (const record of readRecords(ctx.ws, files.success)) {
      counts.succeeded++
      rolledBack.push(idOf(record))
    }
  }
  if (files.failed) {
    for await (const record of readRecords(ctx.ws, files.failed)) {
      const targetId = idOf(record)
      const error = cell(record, 'sf__Error')
      if (classifyDeleteResult({ success: false, error }) === 'already_deleted') {
        counts.alreadyDeleted = (counts.alreadyDeleted ?? 0) + 1
        rolledBack.push(targetId)
      } else {
        counts.failed++
        failures.push({ targetId, outcome: 'failed', message: error })
      }
    }
  }
  if (files.unprocessed) {
    for await (const record of readRecords(ctx.ws, files.unprocessed)) {
      counts.unprocessed++
      failures.push({ targetId: idOf(record), outcome: 'unprocessed', message: UNPROCESSED_MESSAGE })
    }
  }
  for (const id of sent) {
    if (seen.has(id.slice(0, 15))) continue
    counts.unprocessed++
    failures.push({ targetId: id, outcome: 'unprocessed', message: NO_RESULT_MESSAGE })
  }
  counts.processed = counts.succeeded + (counts.alreadyDeleted ?? 0) + counts.failed

  if (rolledBack.length > 0) {
    await ctx.deps.storage.idMap.markRolledBack(
      { mode: run.mode, targetOrgId: run.targetOrgId, object },
      rolledBack,
      nowOf(ctx).toISOString(),
    )
  }
  const sources = failures.length > 0 ? await sourceIdsOf(ctx, object, failures.map((f) => f.targetId)) : new Map<string, string>()
  const errorRows = failures.map((f) => errorRow(sources.get(f.targetId.slice(0, 15)) ?? '', f.outcome, f.message, [f.targetId], []))
  return { counts, errorRows }
}
