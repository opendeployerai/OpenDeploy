/**
 * DataMigrationService run operations (bulk-data-migration task 11.2; design
 * "DataMigrationService").
 *
 * The service only creates and changes stored runs. The MigrationExecutor
 * picks up pending runs on its next tick and runs their stages, so every
 * method here returns as soon as the run is stored.
 *
 * Every start (`startDryRun`, `startRun`, `retry`, `rollback`) checks, in
 * this order, after the run or plan it starts from is found and has work:
 * 1. Both Environments are saved, not removed, authorized, and connected
 *    (R13.1). A retry or Rollback also needs them to point at the same orgs as
 *    the run they belong to, since the ID_Map and Rollback data are scoped by
 *    org id.
 * 2. A Production_Environment target needs `typedLabel === target.label` from
 *    a user (R13.2, R13.3), and
 * 3. is refused for an agent with `production_migration_ui_only`, without an
 *    approval request (R14.4).
 * 4. No other non-dry run is pending or running for the target Environment
 *    (R13.5). Storage enforces the same rule when the run is created, so a
 *    race between two starts still gives `target_busy` naming the other run.
 * 5. The plan lock: no run of the plan is active (R1.8).
 * Dry_Runs write nothing to the target org (R6.6), so they skip checks 2 to 5.
 *
 * Before these checks, `retry` refuses a run that already has a Retry_Run
 * that is active, or finished and not rolled back, with `nothing_to_retry`
 * naming that Retry_Run, so the user retries it instead and no row loads
 * twice (R10.6). A Rollback of the family covers its Retry_Runs.
 *
 * Retries and Rollbacks are started only by the Local_User; the MCP_Server and
 * the Deployment_Assistant offer no tools for them (R14.7).
 *
 * The Idempotency_Key of `startRun` is handled by the MCP_Server's
 * idempotency store, which returns the earlier result for a reused key
 * (R14.5); the service accepts the field so callers can pass the input as is.
 */

import { stat } from 'node:fs/promises'
import path from 'node:path'
import { StorageNotFoundError } from '../storage'
import type { NewMigrationRun } from '../storage/types'
import { NOTHING_TO_RETRY_MESSAGE, ROLLBACK_EXPIRED_MESSAGE } from './run-stages'
import type { DataServiceContext, RunnableEnvironments } from './service'
import { fail, ok } from './service-results'
import { rollbackPlan, runFamily } from './status'
import type { Actor, DataResult, MigrationPlan, MigrationRun, RunRecord, RunStep } from './types'
import { FINAL_RUN_STATUSES } from './types'
import { assertInWorkspace, ERRORS_DIR, migrationWorkspace, RUN_RETENTION_MS, WorkspacePathError, workspacePath } from './workspace'

// ---------------------------------------------------------------------------
// Types

export type StartRunInput = {
  /** Required, exactly, when the target is a Production_Environment (R13.2, R13.3). */
  typedLabel?: string
  /** Handled by the MCP_Server's idempotency store (R14.5). */
  idempotencyKey?: string
}

/** One object of a Rollback preview, in delete order (reverse Load_Order). */
export type RollbackPreviewObject = {
  object: string
  /** Records the run and its Retry_Runs and copy runs inserted; the Rollback deletes them (R12.1, R12.2). */
  inserted: number
  /** Records an upsert updated; they keep their migrated values (R12.1, R12.3). */
  updated: number
}

export type RollbackPreview = {
  runId: string
  /** The run and its Retry_Runs and copy runs, whose inserts the Rollback deletes. */
  runIds: string[]
  objects: RollbackPreviewObject[]
  insertedTotal: number
  updatedTotal: number
  targetEnvId: string
  targetLabel: string | null
  /** True when the target is a Production_Environment, so the Local_User must type its label (R13.2). */
  requiresTypedLabel: boolean
}

/** A Retry_Run, copy run, or Rollback that belongs to a run. */
export type RunChild = Pick<MigrationRun, 'id' | 'kind' | 'status' | 'startedAt' | 'finishedAt'> & {
  /** For a Retry_Run or copy run: a succeeded Rollback covers it, so its parent can be retried again (R10.6). */
  rolledBack: boolean
}

export type RunView = {
  run: MigrationRun
  /** Ordered by seq (R10.1). */
  steps: RunStep[]
  /** Oldest first. */
  children: RunChild[]
}

/** A readable Error_File inside its Migration_Workspace (R10.2, R10.3). */
export type ErrorFileRef = {
  /** Real path, checked to be inside the run's `errors` folder. */
  path: string
  /** Name for the download. */
  fileName: string
}

export type RunOperations = {
  startDryRun(planId: string, actor: Actor): Promise<DataResult<MigrationRun>>
  startRun(planId: string, input: StartRunInput, actor: Actor): Promise<DataResult<MigrationRun>>
  retry(runId: string, typedLabel?: string): Promise<DataResult<MigrationRun>>
  cancel(runId: string): Promise<DataResult<MigrationRun>>
  rollbackPreview(runId: string): Promise<DataResult<RollbackPreview>>
  rollback(runId: string, typedLabel?: string): Promise<DataResult<MigrationRun>>
  getRun(runId: string): Promise<RunView | null>
  errorFile(runId: string, stepId: string): Promise<DataResult<ErrorFileRef>>
}

// ---------------------------------------------------------------------------
// Helpers

/** Run kinds whose rows a Retry_Run can load and whose inserts a Rollback can delete. */
const LOADING_KINDS: readonly MigrationRun['kind'][] = ['run', 'retry', 'copy_missing']

function isFinal(run: Pick<MigrationRun, 'status'>): boolean {
  return FINAL_RUN_STATUSES.includes(run.status)
}

function runNotFound<T = never>(id: string): DataResult<T> {
  return fail('not_found', `No migration run with id ${id} exists.`)
}

function planNotFound<T = never>(id: string): DataResult<T> {
  return fail('not_found', `No migration plan with id ${id} exists.`)
}

function stillRunning<T = never>(run: Pick<MigrationRun, 'id' | 'kind'>): DataResult<T> {
  return fail('target_busy', `The ${run.kind.replace('_', ' ')} ${run.id} is still running. Wait for it to finish.`)
}

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child)
  return relative !== '' && !path.isAbsolute(relative) && relative.split(/[\\/]/)[0] !== '..'
}

async function isFile(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isFile()
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Operations

export function runOperations(ctx: DataServiceContext): RunOperations {
  async function findRun(id: string): Promise<MigrationRun | null> {
    if (typeof id !== 'string' || id === '') return null
    const run = await ctx.storage().migrationRuns.get(id)
    return run && run.mode === ctx.mode() ? run : null
  }

  /** A run's Environments, still pointing at the orgs its ID_Map and Rollback data belong to. */
  async function environmentsOfRun(run: MigrationRun): Promise<DataResult<RunnableEnvironments>> {
    const envs = await ctx.runnableEnvironments(run.sourceEnvId, run.targetEnvId)
    if (!envs.ok) return envs
    for (const role of ['source', 'target'] as const) {
      const now = role === 'source' ? envs.value.sourceOrgId : envs.value.targetOrgId
      const then = role === 'source' ? run.sourceOrgId : run.targetOrgId
      if (now !== then) {
        return fail(
          'environment_unavailable',
          `The ${role} environment "${envs.value[role].label}" is now authorized as a different org than the one the run used.`,
          { rule: role },
        )
      }
    }
    return envs
  }

  /** Checks 2 to 5 of a start that writes to the target org. */
  async function writeChecks(
    envs: RunnableEnvironments,
    planId: string,
    actor: Actor,
    typedLabel: string | undefined,
  ): Promise<DataResult<null>> {
    const confirmed = ctx.confirmTarget(envs.target, actor, typedLabel)
    if (!confirmed.ok) return confirmed
    const free = await ctx.targetFree(envs.target.id)
    if (!free.ok) return free
    const active = await ctx.activeRunOf(planId)
    if (active) {
      return fail('plan_locked', `The plan has a run (${active.id}) that is still running.`, { rule: 'run_active' })
    }
    return ok(null)
  }

  /** A live plan of the current mode with at least one Plan_Object. */
  async function runnablePlan(planId: string): Promise<DataResult<MigrationPlan>> {
    const plan = await ctx.findPlan(planId)
    if (!plan) return planNotFound(planId)
    if (plan.objects.length === 0) return fail('invalid_plan', 'The plan has no objects to migrate.')
    return ok(plan)
  }

  async function createRun(input: NewMigrationRun): Promise<DataResult<MigrationRun>> {
    const created = await ctx.storage().migrationRuns.create(input)
    if (!created.ok) return ctx.targetBusy(created.runningId)
    return ok(created.run)
  }

  /** The run and its Retry_Runs and copy runs, following `parentRunId` (R12.2). */
  async function familyOf(root: MigrationRun): Promise<MigrationRun[]> {
    const runs: MigrationRun[] = [root]
    for (let i = 0; i < runs.length; i++) {
      for (const child of await ctx.storage().migrationRuns.listChildren(runs[i].id)) {
        if (!runs.some((r) => r.id === child.id)) runs.push(child)
      }
    }
    const ids = runFamily(root.id, runs)
    return runs.filter((r) => ids.has(r.id))
  }

  /**
   * The run a Rollback starts from, with its family: a finished run that
   * loaded records, no member still running, and Rollback data within its
   * retention (R12.7). The executor checks the same rules again.
   */
  async function rollbackSource(runId: string): Promise<DataResult<{ root: MigrationRun; family: MigrationRun[] }>> {
    const root = await findRun(runId)
    if (!root) return runNotFound(runId)
    if (!LOADING_KINDS.includes(root.kind)) {
      return fail('not_found', 'Only a Migration_Run, a Retry_Run, or a copy run can be rolled back.')
    }
    const family = await familyOf(root)
    const running = family.find((r) => !isFinal(r))
    if (running) return stillRunning(running)
    const now = ctx.now()
    if (family.some((r) => r.finishedAt !== null && now - Date.parse(r.finishedAt) > RUN_RETENTION_MS)) {
      return fail('rollback_expired', ROLLBACK_EXPIRED_MESSAGE)
    }
    return ok({ root, family })
  }

  /**
   * Whether a succeeded Rollback covers the run: a Rollback of the run itself,
   * or of a run it retried or copied from (a Rollback deletes the whole
   * family), started after the run finished.
   */
  async function isRolledBack(run: MigrationRun): Promise<boolean> {
    if (!isFinal(run)) return false
    const done = Date.parse(run.finishedAt ?? run.startedAt)
    const seen = new Set<string>()
    let current: MigrationRun | null = run
    while (current !== null && !seen.has(current.id)) {
      seen.add(current.id)
      for (const child of await ctx.storage().migrationRuns.listChildren(current.id)) {
        if (child.kind !== 'rollback' || child.status !== 'succeeded') continue
        if (current.id === run.id || Date.parse(child.startedAt) >= done) return true
      }
      if ((current.kind !== 'retry' && current.kind !== 'copy_missing') || current.parentRunId === null) break
      current = await ctx.storage().migrationRuns.get(current.parentRunId)
    }
    return false
  }

  /** The oldest Retry_Run of the run that is active, or finished and not rolled back, else null (R10.6). */
  async function openRetryOf(run: MigrationRun): Promise<MigrationRun | null> {
    for (const child of await ctx.storage().migrationRuns.listChildren(run.id)) {
      if (child.kind !== 'retry') continue
      if (!isFinal(child) || !(await isRolledBack(child))) return child
    }
    return null
  }

  /** Whether a load step of the run has an Error_File with failed or unprocessed rows that still exists (R10.6). */
  async function hasRetryRows(run: MigrationRun): Promise<boolean> {
    const steps = await ctx.storage().runSteps.list(run.id)
    for (const step of steps) {
      if (step.kind !== 'load' || step.errorFile === null) continue
      if ((step.counts.failed ?? 0) + (step.counts.unprocessed ?? 0) === 0) continue
      const file = await errorFilePath(run, step)
      if (file !== null) return true
    }
    return false
  }

  /** The real path of a step's Error_File when it exists inside the run's `errors` folder, else null (R13.6). */
  async function errorFilePath(run: MigrationRun, step: RunStep): Promise<string | null> {
    if (step.errorFile === null) return null
    try {
      const ws = migrationWorkspace(run.id, ctx.dataDir())
      const errorsDir = await workspacePath(ws, ERRORS_DIR)
      const file = await assertInWorkspace(ws, step.errorFile)
      if (!isInside(errorsDir, file)) return null
      return (await isFile(file)) ? file : null
    } catch (error) {
      if (error instanceof WorkspacePathError) return null
      throw error
    }
  }

  return {
    async startDryRun(planId, actor) {
      const plan = await runnablePlan(planId)
      if (!plan.ok) return plan
      const envs = await ctx.runnableEnvironments(plan.value.sourceEnvId, plan.value.targetEnvId)
      if (!envs.ok) return envs
      return createRun({
        mode: plan.value.mode,
        planId: plan.value.id,
        kind: 'dry_run',
        planSnapshot: plan.value,
        sourceEnvId: plan.value.sourceEnvId,
        targetEnvId: plan.value.targetEnvId,
        sourceOrgId: envs.value.sourceOrgId,
        targetOrgId: envs.value.targetOrgId,
        actor,
      })
    },

    async startRun(planId, input, actor) {
      const plan = await runnablePlan(planId)
      if (!plan.ok) return plan
      const envs = await ctx.runnableEnvironments(plan.value.sourceEnvId, plan.value.targetEnvId)
      if (!envs.ok) return envs
      const checked = await writeChecks(envs.value, plan.value.id, actor, input?.typedLabel)
      if (!checked.ok) return checked
      return createRun({
        mode: plan.value.mode,
        planId: plan.value.id,
        kind: 'run',
        planSnapshot: plan.value,
        sourceEnvId: plan.value.sourceEnvId,
        targetEnvId: plan.value.targetEnvId,
        sourceOrgId: envs.value.sourceOrgId,
        targetOrgId: envs.value.targetOrgId,
        actor,
      })
    },

    async retry(runId, typedLabel) {
      const parent = await findRun(runId)
      if (!parent) return runNotFound(runId)
      if (!LOADING_KINDS.includes(parent.kind)) {
        return fail('nothing_to_retry', 'Only a Migration_Run, a Retry_Run, or a copy run can be retried.')
      }
      if (!isFinal(parent)) return stillRunning(parent)
      // Each failed row is retried once: a later retry starts from the Retry_Run's Error_Files.
      const open = await openRetryOf(parent)
      if (open) {
        const message = isFinal(open)
          ? `This run was already retried by ${open.id}. Retry ${open.id} instead to load the rows that still failed.`
          : `This run is already being retried by ${open.id}. Wait for it to finish, then retry ${open.id} if rows still fail.`
        return fail('nothing_to_retry', message, { rule: 'already_retried' })
      }
      if (!(await hasRetryRows(parent))) return fail('nothing_to_retry', NOTHING_TO_RETRY_MESSAGE)
      const envs = await environmentsOfRun(parent)
      if (!envs.ok) return envs
      const checked = await writeChecks(envs.value, parent.planId, 'user', typedLabel)
      if (!checked.ok) return checked
      // The rows come from the parent's Error_Files, transformed with its plan snapshot (R10.6).
      return createRun({
        mode: parent.mode,
        planId: parent.planId,
        kind: 'retry',
        parentRunId: parent.id,
        planSnapshot: parent.planSnapshot,
        sourceEnvId: parent.sourceEnvId,
        targetEnvId: parent.targetEnvId,
        sourceOrgId: parent.sourceOrgId,
        targetOrgId: parent.targetOrgId,
        actor: 'user',
      })
    },

    async cancel(runId) {
      const run = await findRun(runId)
      if (!run) return runNotFound(runId)
      // A finished run has nothing left to cancel; it is returned as it is.
      if (isFinal(run) || run.cancelRequested) return ok(run)
      try {
        // The executor starts no new job and sets the status to canceled (R10.7).
        return ok(await ctx.storage().migrationRuns.update(run.id, { cancelRequested: true }))
      } catch (error) {
        if (error instanceof StorageNotFoundError) return runNotFound(runId)
        throw error
      }
    },

    async rollbackPreview(runId) {
      const source = await rollbackSource(runId)
      if (!source.ok) return source
      const { root, family } = source.value
      const storage = ctx.storage()

      // Load_Order from the family's load steps, which are created in Load_Order.
      const loadOrder: string[] = []
      for (const run of family) {
        for (const step of await storage.runSteps.list(run.id)) {
          if (step.kind === 'load' && !loadOrder.includes(step.object)) loadOrder.push(step.object)
        }
      }
      const familyIds = new Set(family.map((r) => r.id))
      const records: RunRecord[] = []
      for await (const record of storage.runRecords.forRuns([...familyIds])) records.push(record)
      const plan = rollbackPlan(records, loadOrder, familyIds)
      const target = await storage.environments.get(root.targetEnvId)

      return ok({
        runId: root.id,
        runIds: family.map((r) => r.id),
        objects: plan.objects.map((o) => ({ object: o.object, inserted: o.deleteIds.length, updated: o.updatedCount })),
        insertedTotal: plan.insertedTotal,
        updatedTotal: plan.updatedTotal,
        targetEnvId: root.targetEnvId,
        targetLabel: target?.label ?? null,
        requiresTypedLabel: target?.orgType === 'production',
      })
    },

    async rollback(runId, typedLabel) {
      const source = await rollbackSource(runId)
      if (!source.ok) return source
      const { root } = source.value
      const envs = await environmentsOfRun(root)
      if (!envs.ok) return envs
      const checked = await writeChecks(envs.value, root.planId, 'user', typedLabel)
      if (!checked.ok) return checked
      return createRun({
        mode: root.mode,
        planId: root.planId,
        kind: 'rollback',
        parentRunId: root.id,
        planSnapshot: root.planSnapshot,
        sourceEnvId: root.sourceEnvId,
        targetEnvId: root.targetEnvId,
        sourceOrgId: root.sourceOrgId,
        targetOrgId: root.targetOrgId,
        actor: 'user',
      })
    },

    async getRun(runId) {
      const run = await findRun(runId)
      if (!run) return null
      const storage = ctx.storage()
      const [steps, children] = await Promise.all([storage.runSteps.list(run.id), storage.migrationRuns.listChildren(run.id)])
      const views: RunChild[] = []
      for (const child of children) {
        const { id, kind, status, startedAt, finishedAt } = child
        const rolledBack = (kind === 'retry' || kind === 'copy_missing') && (await isRolledBack(child))
        views.push({ id, kind, status, startedAt, finishedAt, rolledBack })
      }
      return { run, steps, children: views }
    },

    async errorFile(runId, stepId) {
      const run = await findRun(runId)
      if (!run) return runNotFound(runId)
      const step = typeof stepId === 'string' && stepId !== '' ? await ctx.storage().runSteps.get(stepId) : null
      if (!step || step.runId !== run.id) return fail('not_found', `The run has no step with id ${stepId}.`)
      if (step.errorFile === null) return fail('not_found', 'The step has no Error_File.')
      const file = await errorFilePath(run, step)
      if (file === null) return fail('not_found', 'The Error_File is no longer available. Error_Files are kept for 30 days.')
      return ok({ path: file, fileName: path.basename(file) })
    },
  }
}
