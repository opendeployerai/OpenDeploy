/**
 * Pure helpers for the deployment review screen (Requirements 8.3–8.5,
 * 9.4–9.6, 10.5, 10.7, 10.8, 11.4, 11.5). Client components import this
 * module, so it holds only types and pure functions.
 */

import type { RunGateReason } from './run-gate'
import type {
  ComponentError,
  DeploymentValidation,
  OrgType,
  TestLevel,
} from '../storage/types'
import type { DeploymentStatus } from '../deployment-types'
import type { DeploymentSource } from '../projects/types'

/** How often the review screen reloads a deployment while a job runs. */
export const POLL_INTERVAL_MS = 3000

export const TEST_LEVEL_LABEL: Record<TestLevel, string> = {
  NoTestRun: 'No tests',
  RunLocalTests: 'Run local tests',
  RunAllTestsInOrg: 'Run all tests in the org',
}

export const PRODUCTION_TEST_LEVEL_NOTE =
  'Production deployments always run local tests (RunLocalTests), as Salesforce requires.'

export type TestLevelChoice = {
  /** The levels the user can pick from, in display order. */
  levels: TestLevel[]
  defaultLevel: TestLevel
  /** True when the target fixes the level and no picker is shown. */
  fixed: boolean
}

/** NoTestRun (default), RunLocalTests, or RunAllTestsInOrg; production is fixed to RunLocalTests (Req 9.3, 9.4, 11.2). */
export function testLevelChoice(orgType: OrgType): TestLevelChoice {
  if (orgType === 'production') {
    return { levels: ['RunLocalTests'], defaultLevel: 'RunLocalTests', fixed: true }
  }
  return {
    levels: ['NoTestRun', 'RunLocalTests', 'RunAllTestsInOrg'],
    defaultLevel: 'NoTestRun',
    fixed: false,
  }
}

/** The typed label must match the target label exactly: same case, no trimming (Req 11.4, 11.5). */
export function canConfirm(typed: string, targetLabel: string): boolean {
  return typed.length > 0 && typed === targetLabel
}

/** Poll while the deployment or its validation is running. */
export function shouldPoll(
  deployment: { status: DeploymentStatus; validation: Pick<DeploymentValidation, 'status'> } | null | undefined,
): boolean {
  if (!deployment) return false
  return deployment.status === 'running' || deployment.validation.status === 'running'
}

type ProductionInput = {
  targetOrgType: OrgType
  targetLabel: string
  selectionHash: string
  /** The hash the run gate uses now; set for project and promotion sources (R6.4). Defaults to `selectionHash`. */
  currentSelectionHash?: string
  validation: Pick<DeploymentValidation, 'status' | 'selectionHash'>
}

/**
 * Why a production deployment cannot start yet, or null when its validation
 * succeeded for the current selection (Req 11.1). Non-production targets
 * never need a validation.
 */
export function productionBlocker(deployment: ProductionInput): { code: RunGateReason; message: string } | null {
  if (deployment.targetOrgType !== 'production') return null
  if (deployment.validation.status !== 'succeeded') {
    return {
      code: 'validation_required',
      message: `Deployments to ${deployment.targetLabel} need a successful validation first.`,
    }
  }
  if (deployment.validation.selectionHash !== (deployment.currentSelectionHash ?? deployment.selectionHash)) {
    return {
      code: 'validation_stale',
      message: 'The selected changes changed after the last validation. Validate again.',
    }
  }
  return null
}

/**
 * How a deployment's Deployment_Source reads in the list and on the review
 * screen (R12.5). Org-to-org deployments return null so those screens stay
 * unchanged (R12.1). A removed project has an empty `projectId` and keeps its
 * stored label (R12.5).
 */
export function describeDeploymentSource(source: DeploymentSource | undefined): string | null {
  if (!source || source.kind === 'org') return null
  const removed = source.projectId === '' ? ' (removed)' : ''
  return source.kind === 'project'
    ? `Project ${source.projectLabel}${removed}`
    : `Promotion in ${source.projectLabel}${removed}`
}

export const VALIDATION_STATUS_LABEL: Record<DeploymentValidation['status'], string> = {
  none: 'Not validated',
  running: 'Validation running',
  succeeded: 'Validation succeeded',
  failed: 'Validation failed',
}

/** "file.cls, line 12, column 4", or the parts that are known. */
export function formatErrorLocation(error: Pick<ComponentError, 'fileName' | 'line' | 'column'>): string {
  const parts: string[] = []
  if (error.fileName) parts.push(error.fileName)
  if (error.line !== null) parts.push(`line ${error.line}`)
  if (error.line !== null && error.column !== null) parts.push(`column ${error.column}`)
  return parts.join(', ')
}

/** One run-gate reason as the API returns it. */
export type GateReasonView = { code: RunGateReason; message: string }

/** A failed action, read from an API error body (`{ error, code, reasons?, runningDeployment?, loginCommands? }`). */
export type ActionFailure = {
  code: string | null
  message: string
  /** Run-gate reasons (start) or availability reasons (validate). */
  reasons: GateReasonView[]
  /** Name of the deployment already running on the target, when the target is busy. */
  runningDeploymentName: string | null
  /** `sf org login` commands for unavailable orgs. */
  loginCommands: string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function readReasons(value: unknown): GateReasonView[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((item) =>
    isRecord(item) && typeof item.code === 'string' && typeof item.message === 'string'
      ? [{ code: item.code as RunGateReason, message: item.message }]
      : [],
  )
}

function readLoginCommands(value: unknown): string[] {
  if (!isRecord(value)) return []
  return [value.source, value.target].filter(
    (command): command is string => typeof command === 'string' && command !== '',
  )
}

export function toActionFailure(body: unknown, fallback: string): ActionFailure {
  if (!isRecord(body)) {
    return { code: null, message: fallback, reasons: [], runningDeploymentName: null, loginCommands: [] }
  }
  const message = typeof body.error === 'string' && body.error.trim() !== '' ? body.error : fallback
  const running = isRecord(body.runningDeployment) && typeof body.runningDeployment.name === 'string'
    ? body.runningDeployment.name
    : null
  return {
    code: typeof body.code === 'string' ? body.code : null,
    message,
    reasons: readReasons(body.reasons),
    runningDeploymentName: running,
    loginCommands: readLoginCommands(body.loginCommands),
  }
}

/**
 * The lines to show for a failed action: each run-gate reason's message when
 * there are any, otherwise the error message; then the running deployment's
 * name when no reason already mentions it.
 */
export function describeActionFailure(failure: ActionFailure): string[] {
  const lines = failure.reasons.length > 0 ? failure.reasons.map((reason) => reason.message) : [failure.message]
  const name = failure.runningDeploymentName
  if (name && !lines.some((line) => line.includes(name))) {
    lines.push(`Running deployment: ${name}.`)
  }
  return lines
}

/** Heading for a finished deployment that did not succeed (Req 10.7, 10.9). */
export function describeOutcome(status: DeploymentStatus): string | null {
  switch (status) {
    case 'failed':
      return 'Deployment failed'
    case 'canceled':
      return 'Deployment canceled'
    default:
      return null
  }
}
