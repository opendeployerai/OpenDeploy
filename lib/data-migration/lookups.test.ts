import { describe, expect, it } from 'vitest'

import type { FieldInfo } from './describe'
import {
  buildMatchMap,
  checkFixedId,
  defaultLookupRule,
  matchQuerySpec,
  resolveExternal,
  type MatchRule,
} from './lookups'

function field(name: string, referenceTo: string[], nillable = true): FieldInfo {
  return {
    name,
    type: 'reference',
    length: 18,
    createable: true,
    updateable: true,
    nillable,
    externalId: false,
    referenceTo,
    relationshipOrder: null,
  }
}

const USER_ID = '005000000000001AAA'

describe('defaultLookupRule', () => {
  it('matches RecordTypeId on DeveloperName (R4.2)', () => {
    const f = field('RecordTypeId', ['RecordType'])
    expect(defaultLookupRule(f, f, USER_ID)).toEqual({ kind: 'match', matchField: 'DeveloperName', fallback: 'blank' })
    const required = field('RecordTypeId', ['RecordType'], false)
    expect(defaultLookupRule(f, required, USER_ID)).toEqual({
      kind: 'match',
      matchField: 'DeveloperName',
      fallback: 'fail',
    })
  })

  it('uses the running user for OwnerId and other User lookups (R4.3)', () => {
    const owner = field('OwnerId', ['Group', 'User'], false)
    expect(defaultLookupRule(owner, owner, USER_ID)).toEqual({ kind: 'fixed', targetId: USER_ID })
    const custom = field('Reviewer__c', ['User'])
    expect(defaultLookupRule(custom, custom, USER_ID)).toEqual({ kind: 'fixed', targetId: USER_ID })
  })

  it('leaves other nillable lookups blank and has no default otherwise (R4.4, R4.1)', () => {
    const product = field('Product__c', ['Product2'])
    expect(defaultLookupRule(product, product, USER_ID)).toEqual({ kind: 'blank' })
    const required = field('Product__c', ['Product2'], false)
    expect(defaultLookupRule(product, required, USER_ID)).toBeNull()
    const owner = field('OwnerId', ['User'], false)
    expect(defaultLookupRule(owner, owner, null)).toBeNull()
  })
})

describe('matchQuerySpec', () => {
  it('scopes RecordTypeId to the record types of the same object (R4.2)', () => {
    const rule: MatchRule = { kind: 'match', matchField: 'DeveloperName', fallback: 'blank' }
    expect(matchQuerySpec('Account', field('RecordTypeId', ['RecordType']), rule)).toEqual({
      objects: ['RecordType'],
      matchField: 'DeveloperName',
      sobjectType: 'Account',
    })
    expect(matchQuerySpec('Case', field('Product__c', ['Product2']), { ...rule, matchField: 'ProductCode' })).toEqual({
      objects: ['Product2'],
      matchField: 'ProductCode',
      sobjectType: null,
    })
  })
})

describe('buildMatchMap', () => {
  const blankRule: MatchRule = { kind: 'match', matchField: 'DeveloperName', fallback: 'blank' }
  const failRule: MatchRule = { ...blankRule, fallback: 'fail' }
  const source = [
    { id: 's1', value: 'Retail' },
    { id: 's2', value: 'Partner' },
    { id: 's3', value: 'Gone' },
    { id: 's4', value: '' },
  ]
  const target = [
    { id: 't1', value: 'Retail' },
    { id: 't2', value: 'Partner' },
    { id: 't3', value: 'Partner' },
  ]

  it('maps a source id when exactly one target record has an equal value (R4.5)', () => {
    const m = buildMatchMap(blankRule, source, target)
    expect([...m.map]).toEqual([['s1', 't1']])
    expect(m.unresolved.get('s2')).toBe('ambiguous')
    expect(m.unresolved.get('s3')).toBe('no_match')
    expect(m.unresolved.get('s4')).toBe('blank_value')
  })

  it('counts the rows that reference unresolved source ids (R4.6)', () => {
    const refs = ['s1', 's1', 's2', 's3', 's9', '', null]
    expect(buildMatchMap(blankRule, source, target, refs).counts).toEqual({
      mapped: 2,
      noMatch: 1,
      ambiguous: 1,
      notInSource: 1,
      blankValue: 0,
      blanked: 3,
      failed: 0,
    })
    const failed = buildMatchMap(failRule, source, target, refs).counts
    expect(failed.blanked).toBe(0)
    expect(failed.failed).toBe(3)
  })

  it('matches polymorphic records only within the same object', () => {
    const m = buildMatchMap(
      blankRule,
      [{ id: 's1', value: 'X', object: 'Account' }],
      [
        { id: 't1', value: 'X', object: 'Contact' },
        { id: 't2', value: 'X', object: 'Account' },
      ],
    )
    expect(m.map.get('s1')).toBe('t2')
  })
})

describe('resolveExternal', () => {
  const rule: MatchRule = { kind: 'match', matchField: 'DeveloperName', fallback: 'fail' }
  const m = buildMatchMap(rule, [{ id: 's1', value: 'A' }, { id: 's2', value: 'B' }], [{ id: 't1', value: 'A' }])

  it('applies each rule kind and keeps blank values blank', () => {
    expect(resolveExternal('F', { kind: 'fixed', targetId: USER_ID }, 's1')).toEqual({ ok: true, value: USER_ID })
    expect(resolveExternal('F', { kind: 'blank' }, 's1')).toEqual({ ok: true, value: '' })
    expect(resolveExternal('F', { kind: 'fixed', targetId: USER_ID }, '')).toEqual({ ok: true, value: '' })
    expect(resolveExternal('F', rule, 's1', m)).toEqual({ ok: true, value: 't1' })
  })

  it('applies the fallback for unresolved ids (R4.6)', () => {
    const failed = resolveExternal('F', rule, 's2', m)
    expect(failed.ok).toBe(false)
    if (!failed.ok) {
      expect(failed.reason).toContain('no target record')
      expect(failed.reason).not.toContain('B')
    }
    expect(resolveExternal('F', { ...rule, fallback: 'blank' }, 's2', m)).toEqual({ ok: true, value: '' })
  })
})

describe('checkFixedId', () => {
  it('rejects ids that are not 15 or 18 characters (R4.7)', () => {
    const r = checkFixedId('005abc', ['User'])
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toMatchObject({ code: 'invalid_lookup_rule', rule: 'id_format' })
    expect(checkFixedId('005000000000001', ['User']).ok).toBe(true)
  })

  it('rejects ids with no record or a record of another object (R4.7)', () => {
    const missing = checkFixedId(USER_ID, ['User'], null)
    expect(!missing.ok && missing.error.rule).toBe('not_found')
    const wrong = checkFixedId(USER_ID, ['User'], { id: USER_ID, object: 'Group' })
    expect(!wrong.ok && wrong.error.rule).toBe('wrong_object')
    expect(checkFixedId('005000000000001', ['User'], { id: USER_ID, object: 'User' })).toEqual({
      ok: true,
      value: '005000000000001',
    })
  })
})
