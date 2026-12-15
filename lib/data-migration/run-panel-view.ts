/**
 * Browser-safe helpers for the run panel of the Data_Migration_Screen (task
 * 14.3): endpoints, labels, polling intervals, which actions a run offers, and
 * the typed-label rule for Production_Environment targets. Pure functions and
 * constants only; nothing here imports CLI or server modules.
 */

import { canConfirm } from '../deployments/confirm'
import type { Environment } from '../storage/types'
import { isActiveRunStatus, planEndpoint, PLANS_ACTIVE_REFRESH_MS } from './screen-view'
import type { RunChild, RunView } from './service-runs'
import type { ExcludedFieldStatus, MigrationRun, RunKind, RunStep, StepKind, StepStatus } from './types'

export type { RollbackPreview, RollbackPreviewObject, RunChild, RunView } from './service-runs'

// ---------------------------------------------------------------------------
// Endpoints

export const DATA_RUNS_ENDPOINT = '/api/data/runs'

export function dryRunEndpoint(planId: string): string {
  return `${planEndpoint(planId)}/dry-run`
}

export function runEndpoint(runId: string): string {
  return `${DATA_RUNS_ENDPOINT}/${encodeURIComponent(runId)}`
}

export function cancelRunEndpoint(runId: string): string {
  return `${runEndpoint(runId)}/cancel`
}

export function retryRunEndpoint(runId: string): string {
  return `${runEndpoint(runId)}/retry`
}

export function rollbackEndpoint(runId: string): string {
  return `${runEndpoint(runId)}/rollback`
}

/** The Error_File of one Run_Step, served as a CSV attachment (R10.2, R10.3). */
export function errorFileEndpoint(runId: string, stepId: string): string {
  return `${runEndpoint(runId)}/steps/${encodeURIComponent(stepId)}/errors`
}

/** How often a run and the run list are read while a run is pending or running. */
export const RUN_ACTIVE_REFRESH_MS = PLANS_ACTIVE_REFRESH_MS

// ---------------------------------------------------------------------------
// Labels

export const RUN_KIND_LABELS: Record<RunKind, string> = {
  dry_run: 'Dry run',
  run: 'Run',
  retry: 'Retry',
  copy_missing: 'Copy missing',
  rollback: 'Rollback',
}

export const STEP_KIND_LABELS: Record<StepKind, string> = {
  export: 'Export',
  load: 'Load',
  deferred_update: 'Deferred update',
  delete: 'Delete',
  compare: 'Compare',
}

export const STEP_STATUS_LABELS: Record<StepStatus, string> = {
  pending: 'Pending',
  running: 'Running',
  succeeded: 'Succeeded',
  failed: 'Failed',
  skipped: 'Skipped',
}

export function stepStatusTone(status: StepStatus): 'neutral' | 'primary' | 'destructive' {
  switch (status) {
    case 'pending':
    case 'running':
      return 'primary'
    case 'failed':
      return 'destructive'
    case 'succeeded':
    case 'skipped':
      return 'neutral'
  }
}

export const EXCLUDED_FIELD_LABELS: Record<ExcludedFieldStatus, string> = {
  not_createable: 'Not createable',
  incompatible: 'Incompatible',
  source_only: 'Source only',
  target_only: 'Target only',
}

// ---------------------------------------------------------------------------
// Polling

/** The run list's refresh interval: every 3 s while any listed run is active, otherwise off. */
export function runsRefreshInterval(data: { runs: readonly Pick<MigrationRun, 'status'>[] } | undefined): number {
  return data?.runs.some((run) => isActiveRunStatus(run.status)) ? RUN_ACTIVE_REFRESH_MS : 0
}

/** One run's refresh interval: every 3 s while it or one of its Retry_Runs or Rollbacks is active (R10.1). */
export function runRefreshInterval(data: Pick<RunView, 'run' | 'children'> | undefined): number {
  if (!data) return 0
  const active = isActiveRunStatus(data.run.status) || data.children.some((child) => isActiveRunStatus(child.status))
  return active ? RUN_ACTIVE_REFRESH_MS : 0
}

// ---------------------------------------------------------------------------
// Environments and typed labels (R13.1 to R13.3)

export type PanelEnvironment = Pick<Environment, 'id' | 'label' | 'orgType'> & {
  availability: { available: true } | { available: false; reason: string }
}

const UNAVAILABLE_REASONS: Record<string, string> = {
  removed: 'was removed',
  not_authorized: 'is not authorized in the Salesforce CLI',
  disconnected: 'is not connected',
}

/**
 * Why the plan cannot be dry-run, run, retried, or rolled back right now, or
 * `null` when both Environments are saved and available (R13.1). `null` is also
 * returned while the Environments load; the server checks again.
 */
export function environmentBlock(
  plan: { sourceEnvId: string; sourceLabel: string | null; targetEnvId: string; targetLabel: string | null },
  environments: readonly PanelEnvironment[] | null,
): string | null {
  if (environments === null) return null
  for (const role of ['source', 'target'] as const) {
    const id = role === 'source' ? plan.sourceEnvId : plan.targetEnvId
    const label = role === 'source' ? plan.sourceLabel : plan.targetLabel
    const env = environments.find((candidate) => candidate.id === id)
    if (!env) return `The ${role} environment${label ? ` "${label}"` : ''} was removed. Choose another one in the plan.`
    if (!env.availability.available) {
      const why = UNAVAILABLE_REASONS[env.availability.reason] ?? 'is not available'
      return `The ${role} environment "${env.label}" ${why}.`
    }
  }
  return null
}

/** The target Environment when it is a Production_Environment, so its label must be typed (R13.2). */
export function productionTarget(targetEnvId: string, environments: readonly PanelEnvironment[] | null): PanelEnvironment | null {
  const env = environments?.find((candidate) => candidate.id === targetEnvId) ?? null
  return env && env.orgType === 'production' ? env : null
}

/** True only when `typed` is exactly the label: same case, no trimming (R13.3). */
export function typedLabelMatches(typed: string, label: string | null): boolean {
  return canConfirm(typed, label)
}

/** The body of a write action: the typed label only when one is required. */
export function typedLabelBody(typed: string | null): { typedLabel?: string } {
  return typed === null ? {} : { typedLabel: typed }
}

// ---------------------------------------------------------------------------
// Actions a run offers

const LOADING_KINDS: readonly RunKind[] = ['run', 'retry', 'copy_missing']

function isFinal(status: MigrationRun['status']): boolean {
  return !isActiveRunStatus(status)
}

/** Rows a load step left failed or unprocessed. */
export function failedRows(step: Pick<RunStep, 'counts'>): number {
  return (step.counts.failed ?? 0) + (step.counts.unprocessed ?? 0)
}

export type RunActions = {
  cancel: boolean
  retry: boolean
  rollback: boolean
}

/**
 * Which of Cancel, Retry, and Rollback to show for a run. The server checks
 * every rule again; this only hides buttons that cannot work.
 * - Cancel: the run is pending or running and no cancel was asked for (R10.7).
 * - Retry: a finished loading run with a load step that has failed or
 *   unprocessed rows and an Error_File, and no Retry_Run of it that is active
 *   or finished without being rolled back; that Retry_Run is retried instead (R10.6).
 * - Rollback: a finished loading run with no active child and no Rollback that
 *   already succeeded (R12.1).
 */
export function runActions(view: Pick<RunView, 'run' | 'steps' | 'children'>): RunActions {
  const { run, steps, children } = view
  const loading = LOADING_KINDS.includes(run.kind)
  const final = isFinal(run.status)
  const childActive = children.some((child) => isActiveRunStatus(child.status))
  const rolledBack = children.some((child) => child.kind === 'rollback' && child.status === 'succeeded')
  const retried = children.some((child) => child.kind === 'retry' && !child.rolledBack)
  return {
    cancel: !final && !run.cancelRequested,
    retry:
      loading &&
      final &&
      !childActive &&
      !rolledBack &&
      !retried &&
      steps.some((step) => step.kind === 'load' && step.errorFile !== null && failedRows(step) > 0),
    rollback: loading && final && !childActive && !rolledBack,
  }
}

// ---------------------------------------------------------------------------
// Text

export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count.toLocaleString('en-US')} ${count === 1 ? one : many}`
}

/** The notice that records an upsert updated keep their migrated values (R12.3). */
export function updatedRecordsNotice(updated: number): string {
  if (updated === 0) return 'No records were updated by an upsert, so nothing keeps migrated values.'
  return `${plural(updated, 'record was', 'records were')} updated by an upsert. A Rollback does not restore them; they keep their migrated values.`
}

/** "Retry of run …" and similar, for a child run row. */
export function childRunLabel(child: Pick<RunChild, 'kind'>): string {
  return RUN_KIND_LABELS[child.kind]
}

/** A short id for display. */
export function shortId(id: string): string {
  return id.length > 8 ? id.slice(0, 8) : id
}
