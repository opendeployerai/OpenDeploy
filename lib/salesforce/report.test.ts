import { describe, expect, it } from 'vitest'
import canceled from '../../test/fixtures/deploy-reports/canceled.json'
import failedComponents from '../../test/fixtures/deploy-reports/failed-components.json'
import failedTests from '../../test/fixtures/deploy-reports/failed-tests.json'
import succeeded from '../../test/fixtures/deploy-reports/succeeded.json'
import type { DeployReport } from './gateway'
import { redact } from './redact'
import { mapReport } from './report'

// The fixtures are recorded reports with org details removed. Passing them
// through `redact` mirrors what the CLI_Runner does before a report is mapped.
function fixture(value: unknown): DeployReport {
  return redact(value) as DeployReport
}

const states = (report: DeployReport) => mapReport(report).steps.map((step) => step.state)
const labels = (report: DeployReport) => mapReport(report).steps.map((step) => step.label)

const base: DeployReport = {
  status: 'InProgress',
  numberComponentsTotal: 4,
  numberComponentsDeployed: 0,
  numberComponentErrors: 0,
  numberTestsTotal: 0,
  numberTestsCompleted: 0,
  numberTestErrors: 0,
  checkOnly: false,
  componentFailures: [],
  testFailures: [],
}

describe('mapReport on recorded reports', () => {
  it('marks every step done for a succeeded deployment', () => {
    const result = mapReport(fixture(succeeded))

    expect(result.outcome).toBe('succeeded')
    expect(result.steps).toEqual([
      { label: 'Validate package', state: 'done' },
      { label: 'Deploy components (3/3)', state: 'done' },
      { label: 'Run tests (4/4)', state: 'done' },
      { label: 'Confirm', state: 'done' },
    ])
    expect(result.errors).toEqual([])
    expect(result.testFailures).toEqual([])
  })

  it('fails at the deploy step and returns each component error', () => {
    const result = mapReport(fixture(failedComponents))

    expect(result.outcome).toBe('failed')
    expect(result.steps.map((step) => step.state)).toEqual(['done', 'failed', 'pending', 'pending'])
    expect(result.steps[1].label).toBe('Deploy components (1/3)')
    expect(result.errors).toEqual([
      {
        component: 'AccountService',
        type: 'ApexClass',
        fileName: 'classes/AccountService.cls',
        line: 12,
        column: 5,
        problem: 'Variable does not exist: acct',
      },
      {
        component: 'Account.Region__c',
        type: 'CustomField',
        fileName: 'objects/Account/fields/Region__c.field-meta.xml',
        line: null,
        column: null,
        problem: 'Picklist value set is not valid',
      },
    ])
    expect(result.testFailures).toEqual([])
  })

  it('fails at the test step and returns each test failure', () => {
    const result = mapReport(fixture(failedTests))

    expect(result.outcome).toBe('failed')
    expect(result.steps.map((step) => step.state)).toEqual(['done', 'done', 'failed', 'pending'])
    expect(result.steps[2].label).toBe('Run tests (4/5)')
    expect(result.errors).toEqual([])
    expect(result.testFailures).toEqual([
      {
        className: 'AccountServiceTest',
        methodName: 'testRegionAssignment',
        message: 'System.AssertException: Assertion Failed: Expected: EMEA, Actual: null',
        stackTrace: 'Class.AccountServiceTest.testRegionAssignment: line 27, column 1',
      },
    ])
  })

  it('marks the step where a canceled deployment stopped as canceled', () => {
    const result = mapReport(fixture(canceled))

    expect(result.outcome).toBe('canceled')
    expect(result.steps).toEqual([
      { label: 'Validate package', state: 'done' },
      { label: 'Deploy components (2/4)', state: 'canceled' },
      { label: 'Run tests', state: 'pending' },
      { label: 'Confirm', state: 'pending' },
    ])
  })
})

describe('mapReport while running', () => {
  it('follows the active step through the design table', () => {
    expect(states({ ...base, status: 'Pending' })).toEqual(['active', 'pending', 'pending', 'pending'])
    expect(states({ ...base, numberComponentsDeployed: 2 })).toEqual([
      'done',
      'active',
      'pending',
      'pending',
    ])
    expect(
      states({ ...base, numberComponentsDeployed: 4, numberTestsTotal: 10, numberTestsCompleted: 3 }),
    ).toEqual(['done', 'done', 'active', 'pending'])
    expect(states({ ...base, numberComponentsDeployed: 4 })).toEqual(['done', 'done', 'done', 'active'])
  })

  it('keeps the active step while canceling', () => {
    const report = { ...base, numberComponentsDeployed: 2 }
    const canceling = mapReport({ ...report, status: 'Canceling' })

    expect(canceling.outcome).toBe('running')
    expect(canceling.steps).toEqual(mapReport(report).steps)
  })

  it('treats SucceededPartial as failed', () => {
    const result = mapReport({ ...base, status: 'SucceededPartial', numberComponentsDeployed: 3, numberComponentErrors: 1 })

    expect(result.outcome).toBe('failed')
    expect(result.steps[1].state).toBe('failed')
  })

  it('clamps counts shown in labels to the totals', () => {
    expect(
      labels({ ...base, numberComponentsDeployed: 9, numberTestsTotal: 2, numberTestsCompleted: -1 }),
    ).toEqual(['Validate package', 'Deploy components (4/4)', 'Run tests (0/2)', 'Confirm'])
  })
})
