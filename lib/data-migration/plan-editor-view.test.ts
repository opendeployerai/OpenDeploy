import { describe, expect, it } from 'vitest'
import type { FieldInfo } from './describe'
import {
  addableObjects,
  describeEndpoint,
  draftProblems,
  externalLookupRows,
  inPlanLookupFields,
  loadOrderRows,
  maskRows,
  newPlanObject,
  parseFilterInput,
  pendingSuggestions,
  planObjectsBody,
  setAllFieldsSelected,
  setFieldSelected,
  type FieldSelectionView,
} from './plan-editor-view'
import type { MigrationPlan, PlanObject } from './types'

const field = (over: Partial<FieldInfo> & { name: string }): FieldInfo => ({
  type: 'string',
  length: 80,
  createable: true,
  updateable: true,
  nillable: true,
  externalId: false,
  referenceTo: [],
  relationshipOrder: null,
  ...over,
})

function entry(f: FieldInfo, status: FieldSelectionView['fields'][number]['status'] = 'selectable', target: FieldInfo | null = f) {
  return { name: f.name, status, reason: status === 'selectable' ? null : 'Not createable in the target org.', source: f, target }
}

const contactView: FieldSelectionView = {
  object: 'Contact',
  fields: [
    entry(field({ name: 'AccountId', type: 'reference', referenceTo: ['Account'] })),
    entry(field({ name: 'Email', type: 'email' })),
    entry(field({ name: 'Id', type: 'id', createable: false }), 'not_createable'),
    entry(field({ name: 'LastName', nillable: false })),
    entry(field({ name: 'OwnerId', type: 'reference', referenceTo: ['User'], nillable: false })),
    entry(field({ name: 'Formula__c', createable: false }), 'not_createable'),
  ],
  preselected: ['AccountId', 'Email', 'LastName', 'OwnerId'],
  externalIdFields: [],
  defaultLookupRules: {
    AccountId: { kind: 'blank' },
    OwnerId: { kind: 'fixed', targetId: '005000000000001AAA' },
  },
  suggestedMasks: { Email: { kind: 'masked_email' }, LastName: { kind: 'scramble' } },
}

describe('describeEndpoint', () => {
  it('encodes the Environments and object as query parameters', () => {
    expect(describeEndpoint('a b', 't', 'Contact')).toBe('/api/data/describe?source=a+b&target=t&object=Contact')
  })
})

describe('newPlanObject (R2.4, R4.2 to R4.4, R5.8)', () => {
  it('starts with the preselected fields, insert, and default lookup rules, without applying masks', () => {
    const planObject = newPlanObject(contactView)
    expect(planObject).toEqual({
      object: 'Contact',
      fields: ['AccountId', 'Email', 'LastName', 'OwnerId'],
      filter: { condition: null, limit: null },
      operation: { kind: 'insert' },
      lookupRules: { AccountId: { kind: 'blank' }, OwnerId: { kind: 'fixed', targetId: '005000000000001AAA' } },
      maskingRules: {},
    })
  })
})

describe('field selection', () => {
  it('drops lookup and masking rules of a cleared field and adds the default rule back on select', () => {
    const base = { ...newPlanObject(contactView), maskingRules: { Email: { kind: 'scramble' as const } } }
    const cleared = setFieldSelected(setFieldSelected(base, 'Email', false, contactView), 'OwnerId', false, contactView)
    expect(cleared.fields).toEqual(['AccountId', 'LastName'])
    expect(cleared.maskingRules).toEqual({})
    expect(cleared.lookupRules).not.toHaveProperty('OwnerId')
    expect(setFieldSelected(cleared, 'OwnerId', true, contactView).lookupRules.OwnerId).toEqual({
      kind: 'fixed',
      targetId: '005000000000001AAA',
    })
  })

  it('select all picks only selectable fields and never Id (R2.5)', () => {
    const none = setAllFieldsSelected(newPlanObject(contactView), false, contactView)
    expect(none.fields).toEqual([])
    expect(setAllFieldsSelected(none, true, contactView).fields).toEqual(['AccountId', 'Email', 'LastName', 'OwnerId'])
  })
})

describe('lookups (R3.1, R4.1)', () => {
  it('splits selected reference fields into In_Plan_Lookups and External_Lookups by the plan objects', () => {
    const planObject = newPlanObject(contactView)
    expect(externalLookupRows(planObject, contactView, ['Contact']).map((r) => r.field)).toEqual(['AccountId', 'OwnerId'])
    expect(externalLookupRows(planObject, contactView, ['Account', 'Contact']).map((r) => r.field)).toEqual(['OwnerId'])
    expect(inPlanLookupFields(planObject, contactView, ['Account', 'Contact'])).toEqual([{ field: 'AccountId', to: ['Account'] }])
  })

  it('reports rules the server would refuse', () => {
    const planObject: PlanObject = {
      ...newPlanObject(contactView),
      lookupRules: { AccountId: { kind: 'match', matchField: '', fallback: 'blank' }, OwnerId: { kind: 'blank' } },
    }
    const problems = draftProblems([planObject], { Contact: contactView })
    expect(problems.map((p) => p.field)).toEqual(['AccountId', 'OwnerId'])
    expect(problems[1].message).toContain('cannot be left blank')
    const fixed = { ...planObject, lookupRules: { AccountId: { kind: 'fixed' as const, targetId: 'abc' } } }
    expect(draftProblems([fixed], { Contact: contactView }).map((p) => p.message)).toEqual([
      'Enter a 15 or 18 character Salesforce record id.',
    ])
  })
})

describe('masking (R5.1, R5.6, R5.8)', () => {
  it('offers maskable selected fields with suggestions for fields that have no rule', () => {
    const planObject = { ...newPlanObject(contactView), maskingRules: { LastName: { kind: 'fixed' as const, value: 'X' } } }
    const rows = maskRows(planObject, contactView)
    expect(rows.map((r) => r.field)).toEqual(['Email', 'LastName'])
    expect(pendingSuggestions(rows)).toEqual({ Email: { kind: 'masked_email' } })
  })

  it('refuses to set a required field blank', () => {
    const planObject = { ...newPlanObject(contactView), maskingRules: { LastName: { kind: 'blank' as const } } }
    expect(draftProblems([planObject], { Contact: contactView })).toEqual([
      { object: 'Contact', field: 'LastName', message: 'This field is required in the target org, so it cannot be set blank.' },
    ])
  })
})

describe('parseFilterInput (R2.7, R2.8)', () => {
  it('accepts an empty box as no filter, and a condition with a limit', () => {
    expect(parseFilterInput({ condition: ' ', limit: '' })).toEqual({ ok: true, filter: { condition: null, limit: null } })
    expect(parseFilterInput({ condition: "Name LIKE 'A%'", limit: '500' })).toEqual({
      ok: true,
      filter: { condition: "Name LIKE 'A%'", limit: 500 },
    })
  })

  it('refuses forbidden keywords and bad limits', () => {
    expect(parseFilterInput({ condition: 'Name = 1; DELETE', limit: '' }).ok).toBe(false)
    expect(parseFilterInput({ condition: 'Id IN (SELECT Id FROM Account)', limit: '' }).ok).toBe(false)
    for (const limit of ['0', '1.5', '-3', '10000001', 'abc']) {
      expect(parseFilterInput({ condition: '', limit }).ok).toBe(false)
    }
  })
})

describe('plan body and object picker', () => {
  const plan: MigrationPlan = {
    id: 'p1',
    mode: 'sample',
    name: 'Seed',
    sourceEnvId: 's',
    targetEnvId: 't',
    objects: [newPlanObject(contactView)],
    options: { skipMigrated: false },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }

  it('keeps the saved basics and options and sends the edited objects', () => {
    expect(planObjectsBody(plan, [])).toEqual({ name: 'Seed', sourceEnvId: 's', targetEnvId: 't', objects: [], options: { skipMigrated: false } })
    expect(planObjectsBody(plan, [], { skipMigrated: true }).options).toEqual({ skipMigrated: true })
  })

  it('offers only objects not in the plan (R2.1)', () => {
    const offered = [
      { name: 'Account', label: 'Account', createable: true, queryable: true },
      { name: 'Contact', label: 'Contact', createable: true, queryable: true },
    ]
    expect(addableObjects(offered, plan.objects).map((o) => o.name)).toEqual(['Account'])
  })
})

describe('loadOrderRows (R3.5)', () => {
  it('lists objects in order with their parents and deferred lookups', () => {
    const rows = loadOrderRows({
      order: ['Account', 'Contact'],
      inPlanLookups: [
        { from: 'Account', field: 'ParentId', to: 'Account', deferrable: true },
        { from: 'Contact', field: 'AccountId', to: 'Account', deferrable: true },
      ],
      deferred: [{ from: 'Account', field: 'ParentId', to: 'Account', deferrable: true }],
      externalLookups: [],
    })
    expect(rows).toEqual([
      { position: 1, object: 'Account', after: [], deferred: [{ field: 'ParentId', to: 'Account' }] },
      { position: 2, object: 'Contact', after: [{ field: 'AccountId', to: 'Account' }], deferred: [] },
    ])
  })
})
