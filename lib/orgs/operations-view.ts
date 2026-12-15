/**
 * Browser-safe helpers for the Orgs_Screen's push, pull, and Test_Run dialogs
 * and the Operations list (R8.3, R8.5 to R8.7, R9.2, R9.6 to R9.8, R12.3).
 *
 * Only type imports from server modules; the validators are pure.
 */

import type { ComponentError, OrgOperation, OrgOperationKind, OrgOperationStatus } from '../storage/types'
import type { SourceConflict, TestRunFailure, TestRunProgress, TestRunResult } from './gateway'
import { validateApexClassName } from './validate'

export const ORG_OPERATIONS_ENDPOINT = '/api/orgs/operations'
export const SCRATCH_PUSH_ENDPOINT = '/api/orgs/scratch/push'
export const SCRATCH_PULL_ENDPOINT = '/api/orgs/scratch/pull'
export const TESTS_ENDPOINT = '/api/orgs/tests'

/** The Operations list and an open dialog read again every 3 s while an operation is active. */
export const OPERATIONS_POLL_MS = 3_000

/** One Org_Operation as the API sends it. */
export type OrgOperationJson = OrgOperation

export function operationEndpoint(id: string): string {
  return `${ORG_OPERATIONS_ENDPOINT}/${encodeURIComponent(id)}`
}

export function isActiveOperation(operation: Pick<OrgOperation, 'status'>): boolean {
  return operation.status === 'pending' || operation.status === 'running'
}

/** SWR `refreshInterval` for the Operations list: 3 s while any row is active, else off. */
export function operationsRefreshInterval(data: { operations: readonly Pick<OrgOperation, 'status'>[] } | undefined): number {
  return data?.operations.some(isActiveOperation) ? OPERATIONS_POLL_MS : 0
}

/** SWR `refreshInterval` for one Org_Operation: 3 s until it reaches a Final_Status. */
export function operationRefreshInterval(data: { operation: Pick<OrgOperation, 'status'> } | undefined): number {
  return data && isActiveOperation(data.operation) ? OPERATIONS_POLL_MS : 0
}

export const OPERATION_KIND_LABELS: Record<OrgOperationKind, string> = {
  scratch_create: 'Create scratch org',
  scratch_delete: 'Delete scratch org',
  push: 'Push',
  pull: 'Pull',
  test_run: 'Run tests',
  sandbox_create: 'Create sandbox',
  sandbox_refresh: 'Refresh sandbox',
  sandbox_delete: 'Delete sandbox',
}

export const OPERATION_STATUS_LABELS: Record<OrgOperationStatus, string> = {
  pending: 'Pending',
  running: 'Running',
  succeeded: 'Succeeded',
  failed: 'Failed',
  canceled: 'Canceled',
}

export type StatusTone = 'neutral' | 'primary' | 'warning' | 'destructive'

export function operationStatusTone(status: OrgOperationStatus): StatusTone {
  if (status === 'succeeded') return 'primary'
  if (status === 'failed') return 'destructive'
  if (status === 'pending' || status === 'running') return 'warning'
  return 'neutral'
}

// ---------------------------------------------------------------------------
// Results

export type DeployedComponent = { type: string; fullName: string; filePath: string; state: string }
export type RetrievedFile = { filePath: string; type: string; fullName: string }

/** What an Org_Operation's stored result shows, read defensively from `unknown`. */
export type OperationResultView =
  | { kind: 'deployed'; deployed: DeployedComponent[] }
  | { kind: 'files'; files: RetrievedFile[] }
  | { kind: 'conflicts'; conflicts: SourceConflict[] }
  | { kind: 'component_errors'; errors: ComponentError[] }
  | { kind: 'test_result'; result: TestRunResult }
  | { kind: 'none' }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function list<T>(value: unknown, read: (item: Record<string, unknown>) => T): T[] {
  return Array.isArray(value) ? value.filter(isRecord).map(read) : []
}

function readTestResult(value: Record<string, unknown>): TestRunResult {
  return {
    passed: num(value.passed),
    failed: num(value.failed),
    skipped: num(value.skipped),
    coveragePercent: typeof value.coveragePercent === 'number' ? value.coveragePercent : null,
    failures: list<TestRunFailure>(value.failures, (f) => ({
      className: str(f.className),
      methodName: str(f.methodName),
      message: str(f.message),
      stackTrace: typeof f.stackTrace === 'string' ? f.stackTrace : null,
    })),
  }
}

export function operationResultView(operation: Pick<OrgOperation, 'kind' | 'result'>): OperationResultView {
  const result = operation.result
  if (!isRecord(result)) return { kind: 'none' }
  if (operation.kind === 'push' || operation.kind === 'pull') {
    if (Array.isArray(result.conflicts)) {
      return {
        kind: 'conflicts',
        conflicts: list(result.conflicts, (c) => ({ type: str(c.type), fullName: str(c.fullName), filePath: str(c.filePath) })),
      }
    }
    if (Array.isArray(result.errors)) {
      return {
        kind: 'component_errors',
        errors: list(result.errors, (e) => ({
          component: str(e.component),
          type: str(e.type),
          fileName: str(e.fileName),
          line: typeof e.line === 'number' ? e.line : null,
          column: typeof e.column === 'number' ? e.column : null,
          problem: str(e.problem),
        })),
      }
    }
    if (operation.kind === 'push' && Array.isArray(result.deployed)) {
      return {
        kind: 'deployed',
        deployed: list(result.deployed, (d) => ({
          type: str(d.type),
          fullName: str(d.fullName),
          filePath: str(d.filePath),
          state: str(d.state),
        })),
      }
    }
    if (operation.kind === 'pull' && Array.isArray(result.files)) {
      return {
        kind: 'files',
        files: list(result.files, (f) => ({ filePath: str(f.filePath), type: str(f.type), fullName: str(f.fullName) })),
      }
    }
    return { kind: 'none' }
  }
  if (operation.kind === 'test_run' && ('passed' in result || 'failed' in result)) {
    return { kind: 'test_result', result: readTestResult(result) }
  }
  return { kind: 'none' }
}

/** `Component (line 3): problem` style location for one component error (R8.3). */
export function componentErrorLocation(error: Pick<ComponentError, 'fileName' | 'line' | 'column'>): string {
  if (!error.fileName) return error.line !== null ? `Line ${error.line}` : ''
  if (error.line === null) return error.fileName
  return error.column !== null ? `${error.fileName}:${error.line}:${error.column}` : `${error.fileName}:${error.line}`
}

/** R9.7: "3 passed, 1 failed, 0 skipped". */
export function testCountsText(result: Pick<TestRunResult, 'passed' | 'failed' | 'skipped'>): string {
  return `${result.passed} passed, ${result.failed} failed, ${result.skipped} skipped`
}

/** R9.7: the overall code coverage, or a note when the run reported none. */
export function coverageText(percent: number | null): string {
  if (percent === null) return 'No code coverage reported'
  const rounded = Math.round(percent * 10) / 10
  return `${rounded}% code coverage`
}

/** Progress of a running Test_Run from `ApexTestRunResult` (R9.5). */
export function testProgressText(progress: unknown): string | null {
  if (!isRecord(progress)) return null
  const p = progress as Partial<TestRunProgress>
  if (p.status === 'Queued') return 'Queued'
  if (typeof p.completed === 'number' && typeof p.enqueued === 'number') {
    const total = p.completed + p.enqueued
    const failed = typeof p.failed === 'number' && p.failed > 0 ? `, ${p.failed} failed` : ''
    return `${p.completed} of ${total} test classes done${failed}`
  }
  return typeof p.status === 'string' ? p.status : null
}

// ---------------------------------------------------------------------------
// Push and pull requests

export type PushPullKind = 'push' | 'pull'

export function pushPullEndpoint(kind: PushPullKind): string {
  return kind === 'push' ? SCRATCH_PUSH_ENDPOINT : SCRATCH_PULL_ENDPOINT
}

export function pushPullBody(projectId: string, org: string, ignoreConflicts = false) {
  return ignoreConflicts ? { projectId, org, ignoreConflicts: true } : { projectId, org }
}

/**
 * R8.6, R8.7: a failed push or pull with Source_Conflicts can run again with
 * `--ignore-conflicts`. Returns the request for that rerun, or null.
 */
export function conflictRerun(
  operation: Pick<OrgOperation, 'kind' | 'status' | 'result' | 'params' | 'projectId'>,
): { kind: PushPullKind; body: { projectId: string; org: string; ignoreConflicts: true } } | null {
  if (operation.kind !== 'push' && operation.kind !== 'pull') return null
  if (operation.status !== 'failed') return null
  if (operationResultView(operation).kind !== 'conflicts') return null
  const params = isRecord(operation.params) ? operation.params : {}
  const projectId = str(params.projectId) || operation.projectId || ''
  const org = str(params.org)
  if (!projectId || !org) return null
  return { kind: operation.kind, body: { projectId, org, ignoreConflicts: true } }
}

// ---------------------------------------------------------------------------
// Test_Run form (R9.2, R9.3)

export type TestSelection = 'local' | 'classes'
export type TestFormValues = { selection: TestSelection; classNames: string }
export const INITIAL_TEST_FORM: TestFormValues = { selection: 'local', classNames: '' }

/** Class names separated by commas, spaces, or new lines; duplicates removed, order kept. */
export function parseClassNames(text: string): string[] {
  const seen = new Set<string>()
  const names: string[] = []
  for (const part of text.split(/[\s,]+/)) {
    if (part === '' || seen.has(part)) continue
    seen.add(part)
    names.push(part)
  }
  return names
}

/** The error to show for the class name list, or null when the form is valid. */
export function validateTestForm(values: TestFormValues): string | null {
  if (values.selection === 'local') return null
  const names = parseClassNames(values.classNames)
  if (names.length === 0) return 'Enter at least one Apex test class name.'
  for (const name of names) {
    const check = validateApexClassName(name)
    if (!check.ok) return check.message
  }
  return null
}

export function testRunBody(org: string, values: TestFormValues) {
  return values.selection === 'local'
    ? { org, level: 'RunLocalTests' as const }
    : { org, classNames: parseClassNames(values.classNames) }
}
