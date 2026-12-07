import { describe, expect, it } from 'vitest'

import {
  checkRunGate,
  checkValidationGate,
  selectionHash,
  selectTestLevel,
  type RunGateInput,
} from './run-gate'

const HASH = selectionHash(['ApexClass:A', 'CustomObject:B'])

function input(overrides: Partial<RunGateInput> = {}): RunGateInput {
  return {
    status: 'queued',
    source: { available: true },
    target: { available: true },
    targetBusy: false,
    targetOrgType: 'sandbox',
    targetLabel: 'UAT',
    validation: { status: 'none', selectionHash: null, quickDeployEligible: false },
    currentSelectionHash: HASH,
    typedLabel: null,
    ...overrides,
  }
}

function production(overrides: Partial<RunGateInput> = {}): RunGateInput {
  return input({
    targetOrgType: 'production',
    targetLabel: 'Prod',
    typedLabel: 'Prod',
    validation: { status: 'succeeded', selectionHash: HASH, quickDeployEligible: false },
    ...overrides,
  })
}

describe('selectTestLevel', () => {
  it('forces RunLocalTests for production', () => {
    expect(selectTestLevel('production', undefined)).toBe('RunLocalTests')
    expect(selectTestLevel('production', 'NoTestRun')).toBe('RunLocalTests')
  })

  it('uses the requested level for other targets, defaulting to NoTestRun', () => {
    expect(selectTestLevel('sandbox', 'RunAllTestsInOrg')).toBe('RunAllTestsInOrg')
    expect(selectTestLevel('scratch', undefined)).toBe('NoTestRun')
  })
})

describe('selectionHash', () => {
  it('ignores order', () => {
    expect(selectionHash(['B', 'A', 'C'])).toBe(selectionHash(['C', 'B', 'A']))
  })

  it('differs for different selections and is a sha256 hex digest', () => {
    expect(selectionHash(['A'])).not.toBe(selectionHash(['A', 'B']))
    expect(selectionHash([])).toMatch(/^[0-9a-f]{64}$/)
  })
})

describe('checkRunGate', () => {
  it('allows a queued non-production deployment with a deploy plan', () => {
    expect(checkRunGate(input())).toEqual({ ok: true, plan: 'deploy' })
  })

  it('reports every failing reason', () => {
    const result = checkRunGate(
      production({
        status: 'draft',
        source: { available: false, reason: 'removed', loginCommand: 'sf org login web' },
        target: { available: false, reason: 'not_authorized', loginCommand: 'sf org login web' },
        targetBusy: true,
        validation: { status: 'failed', selectionHash: HASH, quickDeployEligible: false },
        typedLabel: 'prod',
      }),
    )
    expect(result).toEqual({
      ok: false,
      reasons: [
        'not_queued',
        'source_removed',
        'target_unavailable',
        'target_busy',
        'validation_required',
        'confirmation_mismatch',
      ],
    })
  })

  it('maps disconnected source and removed target', () => {
    const result = checkRunGate(
      input({
        source: { available: false, reason: 'disconnected', loginCommand: 'x' },
        target: { available: false, reason: 'removed', loginCommand: 'x' },
      }),
    )
    expect(result).toEqual({ ok: false, reasons: ['source_unavailable', 'target_removed'] })
  })

  it('rejects production with a stale validation', () => {
    const result = checkRunGate(
      production({ currentSelectionHash: selectionHash(['ApexClass:Other']) }),
    )
    expect(result).toEqual({ ok: false, reasons: ['validation_stale'] })
  })

  it('requires an exact label match for production', () => {
    expect(checkRunGate(production({ typedLabel: 'Prod ' }))).toEqual({
      ok: false,
      reasons: ['confirmation_mismatch'],
    })
    expect(checkRunGate(production({ typedLabel: undefined }))).toEqual({
      ok: false,
      reasons: ['confirmation_mismatch'],
    })
  })

  it('plans quick deploy only for a quick-deploy-eligible production validation', () => {
    expect(checkRunGate(production())).toEqual({ ok: true, plan: 'deploy' })
    expect(
      checkRunGate(
        production({
          validation: { status: 'succeeded', selectionHash: HASH, quickDeployEligible: true },
        }),
      ),
    ).toEqual({ ok: true, plan: 'quick' })
    expect(
      checkRunGate(
        input({
          validation: { status: 'succeeded', selectionHash: HASH, quickDeployEligible: true },
        }),
      ),
    ).toEqual({ ok: true, plan: 'deploy' })
  })
})

describe('checkValidationGate', () => {
  it('checks only status and availability', () => {
    expect(checkValidationGate(production({ targetBusy: true, typedLabel: 'nope' }))).toEqual({
      ok: true,
    })
    expect(
      checkValidationGate(
        input({ status: 'running', target: { available: false, reason: 'disconnected' } }),
      ),
    ).toEqual({ ok: false, reasons: ['not_queued', 'target_unavailable'] })
  })
})
