import { describe, expect, it } from 'vitest'
import {
  comparableFieldNames,
  comparisonEndpoint,
  comparisonRefreshInterval,
  COMPARISON_ACTIVE_REFRESH_MS,
  EMPTY_FILTER,
  objectComparisonBody,
  planComparisonBody,
  toMatchKey,
  toSoqlFilter,
  typedLabelMatches,
  type ObjectComparisonValues,
} from './compare-view'

const values = (over: Partial<ObjectComparisonValues> = {}): ObjectComparisonValues => ({
  sourceEnvId: 'src',
  targetEnvId: 'tgt',
  object: 'Account',
  comparedFields: ['Name', 'Phone'],
  sourceFilter: { condition: " Industry = 'Tech' ", limit: '' },
  separateTargetFilter: false,
  targetFilter: EMPTY_FILTER,
  matchKey: { kind: 'default' },
  ...over,
})

describe('comparisonEndpoint', () => {
  it('encodes the id and adds only the page parts that are set', () => {
    expect(comparisonEndpoint('a/b')).toBe('/api/data/comparisons/a%2Fb')
    expect(comparisonEndpoint('c1', { object: 'Account', offset: 50, limit: 50 })).toBe(
      '/api/data/comparisons/c1?object=Account&offset=50&limit=50',
    )
    expect(comparisonEndpoint('c1', { object: null, offset: 0 })).toBe('/api/data/comparisons/c1')
  })
})

describe('comparisonRefreshInterval', () => {
  it('polls only while the comparison is pending or running', () => {
    expect(comparisonRefreshInterval({ comparison: { status: 'pending' } })).toBe(COMPARISON_ACTIVE_REFRESH_MS)
    expect(comparisonRefreshInterval({ comparison: { status: 'running' } })).toBe(COMPARISON_ACTIVE_REFRESH_MS)
    expect(comparisonRefreshInterval({ comparison: { status: 'succeeded' } })).toBe(0)
    expect(comparisonRefreshInterval(undefined)).toBe(0)
  })
})

describe('toMatchKey (R15.4, R15.5)', () => {
  it('sends nothing for the default and checks incomplete choices', () => {
    expect(toMatchKey({ kind: 'default' })).toEqual({ ok: true, value: undefined })
    expect(toMatchKey({ kind: 'id_map' })).toEqual({ ok: true, value: { kind: 'id_map' } })
    expect(toMatchKey({ kind: 'external_id', field: '' }).ok).toBe(false)
    expect(toMatchKey({ kind: 'composite', fields: [] }).ok).toBe(false)
    expect(toMatchKey({ kind: 'composite', fields: ['A', 'B', 'C', 'D'] }).ok).toBe(false)
    expect(toMatchKey({ kind: 'composite', fields: ['Name', 'Name', 'Phone'] })).toEqual({
      ok: true,
      value: { kind: 'composite', fields: ['Name', 'Phone'] },
    })
  })
})

describe('toSoqlFilter', () => {
  it('treats blanks as none and refuses a bad limit', () => {
    expect(toSoqlFilter({ condition: '  ', limit: '' })).toEqual({ ok: true, value: { condition: null, limit: null } })
    expect(toSoqlFilter({ condition: 'A = 1', limit: '10' })).toEqual({ ok: true, value: { condition: 'A = 1', limit: 10 } })
    expect(toSoqlFilter({ condition: '', limit: '0' }).ok).toBe(false)
    expect(toSoqlFilter({ condition: '', limit: '1.5' }).ok).toBe(false)
  })
})

describe('objectComparisonBody (R15.2, R15.3)', () => {
  it('uses the source filter in both orgs unless a target filter is chosen', () => {
    const built = objectComparisonBody(values())
    expect(built).toEqual({
      ok: true,
      body: {
        sourceEnvId: 'src',
        targetEnvId: 'tgt',
        object: {
          object: 'Account',
          comparedFields: ['Name', 'Phone'],
          sourceFilter: { condition: "Industry = 'Tech'", limit: null },
          targetFilter: null,
        },
      },
    })
    const separate = objectComparisonBody(
      values({ separateTargetFilter: true, targetFilter: { condition: 'A = 1', limit: '5' }, matchKey: { kind: 'id_map' } }),
    )
    expect(separate.ok && 'object' in separate.body && separate.body.object.targetFilter).toEqual({ condition: 'A = 1', limit: 5 })
    expect(separate.ok && 'object' in separate.body && separate.body.object.matchKey).toEqual({ kind: 'id_map' })
  })

  it('reports each missing choice next to its control', () => {
    const built = objectComparisonBody(
      values({ sourceEnvId: 'x', targetEnvId: 'x', object: '', comparedFields: [], matchKey: { kind: 'external_id', field: '' } }),
    )
    expect(built.ok).toBe(false)
    if (!built.ok) expect(Object.keys(built.errors).sort()).toEqual(['comparedFields', 'matchKey', 'object', 'targetEnvId'])
  })
})

describe('planComparisonBody (R15.1)', () => {
  it('lists only objects with a chosen Match_Key', () => {
    expect(planComparisonBody('p1', { Account: { kind: 'default' } })).toEqual({ ok: true, body: { planId: 'p1' } })
    expect(planComparisonBody('p1', { Account: { kind: 'default' }, Contact: { kind: 'composite', fields: ['Email'] } })).toEqual({
      ok: true,
      body: { planId: 'p1', objects: [{ object: 'Contact', matchKey: { kind: 'composite', fields: ['Email'] } }] },
    })
    expect(planComparisonBody('p1', { Contact: { kind: 'external_id', field: '' } })).toMatchObject({
      ok: false,
      errors: { Contact: expect.any(String) },
    })
  })
})

describe('comparableFieldNames (R15.6)', () => {
  it('keeps fields in both orgs with compatible types, without Id', () => {
    expect(
      comparableFieldNames([
        { name: 'Id', status: 'selectable' },
        { name: 'Name', status: 'selectable' },
        { name: 'Formula__c', status: 'not_createable' },
        { name: 'Only__c', status: 'source_only' },
        { name: 'Type__c', status: 'incompatible' },
      ]),
    ).toEqual(['Name', 'Formula__c'])
  })
})

describe('typedLabelMatches (R13.2)', () => {
  it('needs the exact label', () => {
    expect(typedLabelMatches('Prod', 'Prod')).toBe(true)
    expect(typedLabelMatches('prod', 'Prod')).toBe(false)
    expect(typedLabelMatches('Prod ', 'Prod')).toBe(false)
    expect(typedLabelMatches('', null)).toBe(false)
  })
})
