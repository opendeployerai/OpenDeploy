import { describe, expect, it } from 'vitest'
import {
  dataScreenState,
  duplicateName,
  planBasicsErrorField,
  plansRefreshInterval,
  PLANS_ACTIVE_REFRESH_MS,
  toDataApiError,
  updatePlanBasicsBody,
  validatePlanBasics,
} from './screen-view'
import type { MigrationPlan } from './types'

describe('dataScreenState', () => {
  it('parses the tab and plan, defaulting to the Plans tab', () => {
    expect(dataScreenState.parse('')).toEqual({ tab: 'plans', planId: null })
    expect(dataScreenState.parse('?tab=compare&plan=p1')).toEqual({ tab: 'compare', planId: 'p1' })
    expect(dataScreenState.parse('?tab=bogus&plan=')).toEqual({ tab: 'plans', planId: null })
  })

  it('serializes back to the same state, omitting defaults', () => {
    expect(dataScreenState.serialize({ tab: 'plans', planId: null })).toBe('')
    const query = dataScreenState.serialize({ tab: 'runs', planId: 'a b' })
    expect(dataScreenState.parse(query)).toEqual({ tab: 'runs', planId: 'a b' })
  })
})

describe('validatePlanBasics (R1.2 to R1.4)', () => {
  const values = { name: 'Seed QA', sourceEnvId: 'e1', targetEnvId: 'e2' }

  it('accepts a name and two different Environments', () => {
    expect(validatePlanBasics(values, ['Other'])).toEqual({})
  })

  it('requires a name, a source, and a target', () => {
    const errors = validatePlanBasics({ name: '  ', sourceEnvId: '', targetEnvId: '' }, [])
    expect(Object.keys(errors).sort()).toEqual(['name', 'sourceEnvId', 'targetEnvId'])
  })

  it('rejects a name used by another plan ignoring case, and a long name', () => {
    expect(validatePlanBasics({ ...values, name: ' seed qa ' }, ['Seed QA']).name).toMatch(/unique/)
    expect(validatePlanBasics({ ...values, name: 'x'.repeat(81) }, []).name).toMatch(/80/)
  })

  it('rejects the same Environment as source and target', () => {
    expect(validatePlanBasics({ ...values, targetEnvId: 'e1' }, []).targetEnvId).toMatch(/different/)
  })
})

describe('server errors', () => {
  it('keeps the error details of a Data_Migrator error body', () => {
    const error = toDataApiError(
      400,
      { error: 'Bad name', code: 'invalid_plan_name', rule: 'duplicate', field: 'Name' },
      'fallback',
    )
    expect(error.message).toBe('Bad name')
    expect(error.code).toBe('invalid_plan_name')
    expect(error.rule).toBe('duplicate')
    expect(error.field).toBe('Name')
    expect(error.object).toBeNull()
  })

  it('maps name and same-environment errors to their controls', () => {
    expect(planBasicsErrorField(toDataApiError(400, { code: 'invalid_plan_name' }, 'x'))).toBe('name')
    expect(planBasicsErrorField(toDataApiError(400, { code: 'same_environment' }, 'x'))).toBe('targetEnvId')
    expect(planBasicsErrorField(toDataApiError(409, { code: 'plan_locked' }, 'x'))).toBeNull()
    expect(planBasicsErrorField(new Error('network'))).toBeNull()
  })
})

describe('duplicateName (R1.6)', () => {
  it('suggests a free "(copy)" name', () => {
    expect(duplicateName('Seed', ['Seed'])).toBe('Seed (copy)')
    expect(duplicateName('Seed', ['Seed', 'seed (COPY)'])).toBe('Seed (copy 2)')
  })

  it('stays within 80 characters', () => {
    const name = duplicateName('x'.repeat(80), [])
    expect(name.length).toBe(80)
    expect(name.endsWith(' (copy)')).toBe(true)
  })
})

describe('updatePlanBasicsBody', () => {
  it('keeps the objects and options of the plan', () => {
    const plan = {
      id: 'p1',
      name: 'Old',
      sourceEnvId: 'e1',
      targetEnvId: 'e2',
      objects: [
        {
          object: 'Account',
          fields: ['Name'],
          filter: { condition: null, limit: null },
          operation: { kind: 'insert' },
          lookupRules: {},
          maskingRules: {},
        },
      ],
      options: { skipMigrated: false },
    } as unknown as MigrationPlan
    expect(updatePlanBasicsBody(plan, { name: ' New ', sourceEnvId: 'e2', targetEnvId: 'e3' })).toEqual({
      name: 'New',
      sourceEnvId: 'e2',
      targetEnvId: 'e3',
      objects: plan.objects,
      options: { skipMigrated: false },
    })
  })
})

describe('plansRefreshInterval', () => {
  it('polls only while a latest run is pending or running', () => {
    expect(plansRefreshInterval(undefined)).toBe(0)
    expect(plansRefreshInterval({ plans: [{ latestRun: null }, { latestRun: { status: 'failed' } }] })).toBe(0)
    expect(plansRefreshInterval({ plans: [{ latestRun: { status: 'running' } }] })).toBe(PLANS_ACTIVE_REFRESH_MS)
  })
})
