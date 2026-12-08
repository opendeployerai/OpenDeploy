import { describe, expect, it } from 'vitest'
import fc from 'fast-check'

import {
  canConfirm,
  describeActionFailure,
  describeDeploymentSource,
  describeOutcome,
  formatErrorLocation,
  productionBlocker,
  shouldPoll,
  testLevelChoice,
  toActionFailure,
} from './review-view'

describe('testLevelChoice', () => {
  it('offers three levels with NoTestRun as default for non-production targets', () => {
    for (const orgType of ['sandbox', 'scratch'] as const) {
      expect(testLevelChoice(orgType)).toEqual({
        levels: ['NoTestRun', 'RunLocalTests', 'RunAllTestsInOrg'],
        defaultLevel: 'NoTestRun',
        fixed: false,
      })
    }
  })

  it('fixes production to RunLocalTests', () => {
    expect(testLevelChoice('production')).toEqual({
      levels: ['RunLocalTests'],
      defaultLevel: 'RunLocalTests',
      fixed: true,
    })
  })
})

describe('canConfirm', () => {
  it('accepts only the exact label', () => {
    expect(canConfirm('Production', 'Production')).toBe(true)
    expect(canConfirm('production', 'Production')).toBe(false)
    expect(canConfirm('Production ', 'Production')).toBe(false)
    expect(canConfirm('', 'Production')).toBe(false)
  })

  it('is true exactly when the strings are equal and non-empty', () => {
    fc.assert(
      fc.property(fc.string(), fc.string(), (typed, label) => {
        expect(canConfirm(typed, label)).toBe(typed !== '' && typed === label)
      }),
    )
  })
})

describe('shouldPoll', () => {
  it('polls while the deployment or its validation runs', () => {
    expect(shouldPoll({ status: 'running', validation: { status: 'none' } })).toBe(true)
    expect(shouldPoll({ status: 'queued', validation: { status: 'running' } })).toBe(true)
    expect(shouldPoll({ status: 'queued', validation: { status: 'succeeded' } })).toBe(false)
    expect(shouldPoll({ status: 'succeeded', validation: { status: 'none' } })).toBe(false)
    expect(shouldPoll(undefined)).toBe(false)
  })
})

describe('productionBlocker', () => {
  const base = {
    targetOrgType: 'production' as const,
    targetLabel: 'Prod',
    selectionHash: 'h1',
  }

  it('never blocks non-production targets', () => {
    expect(
      productionBlocker({ ...base, targetOrgType: 'sandbox', validation: { status: 'none', selectionHash: null } }),
    ).toBeNull()
  })

  it('requires a successful validation of the current selection', () => {
    expect(productionBlocker({ ...base, validation: { status: 'failed', selectionHash: 'h1' } })?.code).toBe(
      'validation_required',
    )
    expect(productionBlocker({ ...base, validation: { status: 'succeeded', selectionHash: 'h0' } })?.code).toBe(
      'validation_stale',
    )
    expect(productionBlocker({ ...base, validation: { status: 'succeeded', selectionHash: 'h1' } })).toBeNull()
  })
})

describe('formatErrorLocation', () => {
  it('joins the known parts', () => {
    expect(formatErrorLocation({ fileName: 'classes/A.cls', line: 12, column: 4 })).toBe(
      'classes/A.cls, line 12, column 4',
    )
    expect(formatErrorLocation({ fileName: 'classes/A.cls', line: null, column: null })).toBe('classes/A.cls')
    expect(formatErrorLocation({ fileName: '', line: 3, column: null })).toBe('line 3')
  })
})

describe('toActionFailure and describeActionFailure', () => {
  it('reads run-gate reasons and the running deployment from a 409 body', () => {
    const failure = toActionFailure(
      {
        error: 'Refused.',
        code: 'gate_failed',
        reasons: [
          { code: 'validation_required', message: 'Deployments to Prod need a successful validation first.' },
          { code: 'target_busy', message: 'Another deployment (Hotfix) is running on Prod.' },
        ],
        runningDeployment: { id: 'd2', name: 'Hotfix' },
        loginCommands: { source: null, target: 'sf org login web --alias prod' },
      },
      'Could not start.',
    )
    expect(failure.code).toBe('gate_failed')
    expect(failure.runningDeploymentName).toBe('Hotfix')
    expect(failure.loginCommands).toEqual(['sf org login web --alias prod'])
    expect(describeActionFailure(failure)).toEqual([
      'Deployments to Prod need a successful validation first.',
      'Another deployment (Hotfix) is running on Prod.',
    ])
  })

  it('adds the running deployment name when no reason mentions it', () => {
    const failure = toActionFailure(
      { error: 'Busy.', code: 'target_busy', runningDeployment: { id: 'd2', name: 'Hotfix' } },
      'Could not start.',
    )
    expect(describeActionFailure(failure)).toEqual(['Busy.', 'Running deployment: Hotfix.'])
  })

  it('falls back when the body is not an error object', () => {
    const failure = toActionFailure(null, 'Could not start.')
    expect(describeActionFailure(failure)).toEqual(['Could not start.'])
  })
})

describe('describeOutcome', () => {
  it('names failed and canceled outcomes only', () => {
    expect(describeOutcome('failed')).toBe('Deployment failed')
    expect(describeOutcome('canceled')).toBe('Deployment canceled')
    expect(describeOutcome('succeeded')).toBeNull()
  })
})

describe('productionBlocker with a project source', () => {
  it('blocks a validation made before the files on disk changed', () => {
    const input = {
      targetOrgType: 'production' as const,
      targetLabel: 'Prod',
      selectionHash: 'h1',
      currentSelectionHash: 'h2',
      validation: { status: 'succeeded' as const, selectionHash: 'h1' },
    }
    expect(productionBlocker(input)?.code).toBe('validation_stale')
    expect(productionBlocker({ ...input, currentSelectionHash: 'h1' })).toBeNull()
  })
})

describe('describeDeploymentSource', () => {
  it('returns null for org sources so org screens stay unchanged', () => {
    expect(describeDeploymentSource({ kind: 'org' })).toBeNull()
    expect(describeDeploymentSource(undefined)).toBeNull()
  })

  it('labels project and promotion sources and marks a removed project', () => {
    expect(describeDeploymentSource({ kind: 'project', projectId: 'p1', projectLabel: 'Core' })).toBe('Project Core')
    expect(describeDeploymentSource({ kind: 'project', projectId: '', projectLabel: 'Core' })).toBe(
      'Project Core (removed)',
    )
    expect(
      describeDeploymentSource({ kind: 'promotion', projectId: 'p1', projectLabel: 'Core', promotionId: 'x', worktree: 'w' }),
    ).toBe('Promotion in Core')
  })
})