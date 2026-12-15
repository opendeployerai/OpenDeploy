/**
 * Maps a `sf project deploy report` result to OpenDeployer's four-step progress,
 * an outcome, and the reported component errors and test failures
 * (Req 9.5, 9.6, 10.5, 10.6, 10.7, 10.9).
 */

import { DEPLOY_STEPS, type StepState, type StepView } from '../deployment-types'
import type { ComponentError, TestFailure } from '../storage/types'
import type { DeployReport } from './gateway'

export type { DeployReport } from './gateway'

export type ReportOutcome = 'running' | 'succeeded' | 'failed' | 'canceled'

export type MappedReport = {
  outcome: ReportOutcome
  /** Always the four DEPLOY_STEPS, in order. */
  steps: StepView[]
  errors: ComponentError[]
  testFailures: TestFailure[]
}

const VALIDATE = 0
const DEPLOY = 1
const TESTS = 2
const CONFIRM = 3

/** A non-negative integer; anything else becomes 0. */
function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

function clamp(value: number, total: number): number {
  return Math.min(Math.max(value, 0), total)
}

/** Index of the step the job is on (while running) or stopped at. */
function currentStep(report: DeployReport): number {
  if (report.status === 'Pending') return VALIDATE

  const componentsTotal = count(report.numberComponentsTotal)
  if (componentsTotal === 0) return VALIDATE

  const componentsDone =
    count(report.numberComponentErrors) === 0 &&
    count(report.numberComponentsDeployed) >= componentsTotal
  if (!componentsDone) return DEPLOY

  const testsDone =
    count(report.numberTestErrors) === 0 &&
    count(report.numberTestsCompleted) >= count(report.numberTestsTotal)
  if (!testsDone) return TESTS

  return CONFIRM
}

function outcomeOf(status: DeployReport['status']): ReportOutcome {
  switch (status) {
    case 'Succeeded':
      return 'succeeded'
    case 'SucceededPartial':
    case 'Failed':
      return 'failed'
    case 'Canceled':
      return 'canceled'
    default:
      // Pending, InProgress, Canceling, and any status the CLI adds later.
      return 'running'
  }
}

function stepLabels(report: DeployReport): string[] {
  const componentsTotal = count(report.numberComponentsTotal)
  const testsTotal = count(report.numberTestsTotal)
  return DEPLOY_STEPS.map((label, index) => {
    if (index === DEPLOY && componentsTotal > 0) {
      const deployed = clamp(count(report.numberComponentsDeployed), componentsTotal)
      return `${label} (${deployed}/${componentsTotal})`
    }
    if (index === TESTS && testsTotal > 0) {
      const completed = clamp(count(report.numberTestsCompleted), testsTotal)
      return `${label} (${completed}/${testsTotal})`
    }
    return label
  })
}

function toComponentError(error: ComponentError): ComponentError {
  return {
    component: error.component,
    type: error.type,
    fileName: error.fileName,
    line: error.line ?? null,
    column: error.column ?? null,
    problem: error.problem,
  }
}

function toTestFailure(failure: TestFailure): TestFailure {
  return {
    className: failure.className,
    methodName: failure.methodName,
    message: failure.message,
    stackTrace: failure.stackTrace ?? null,
  }
}

export function mapReport(report: DeployReport): MappedReport {
  const outcome = outcomeOf(report.status)
  const labels = stepLabels(report)
  const current = currentStep(report)

  const stoppedState: StepState | null =
    outcome === 'failed' ? 'failed' : outcome === 'canceled' ? 'canceled' : null

  const steps = labels.map((label, index): StepView => {
    if (outcome === 'succeeded') return { label, state: 'done' }
    if (index < current) return { label, state: 'done' }
    if (index > current) return { label, state: 'pending' }
    return { label, state: stoppedState ?? 'active' }
  })

  return {
    outcome,
    steps,
    errors: Array.isArray(report.componentFailures)
      ? report.componentFailures.map(toComponentError)
      : [],
    testFailures: Array.isArray(report.testFailures) ? report.testFailures.map(toTestFailure) : [],
  }
}
