import { describe, expect, it } from 'vitest'
import {
  classifyLookups,
  mappedObjects,
  planCycleError,
  planLoadOrder,
  type Edge,
  type LookupFieldFacts,
} from './graph'

function ref(name: string, referenceTo: string[], opts: Partial<LookupFieldFacts> = {}): LookupFieldFacts {
  return { name, type: 'reference', nillable: true, referenceTo, relationshipOrder: null, ...opts }
}

function edge(from: string, field: string, to: string, deferrable = true): Edge {
  return { from, field, to, deferrable }
}

describe('classifyLookups', () => {
  it('splits selected reference fields into in-plan edges and external lookups (R3.1)', () => {
    const contact = [
      ref('AccountId', ['Account']),
      ref('OwnerId', ['User']),
      ref('ReportsToId', ['Contact']),
      { name: 'LastName', type: 'string', nillable: false, referenceTo: [], relationshipOrder: null },
    ]
    const result = classifyLookups(
      [
        { object: 'Account', fields: ['Name'] },
        { object: 'Contact', fields: ['AccountId', 'OwnerId', 'ReportsToId', 'LastName'] },
      ],
      {
        Account: { source: [], target: [] },
        Contact: { source: contact, target: contact },
      },
    )
    expect(result.inPlan).toEqual([edge('Contact', 'AccountId', 'Account'), edge('Contact', 'ReportsToId', 'Contact')])
    expect(result.external).toEqual([{ object: 'Contact', field: 'OwnerId', referenceTo: ['User'] }])
  })

  it('gives one edge per referenced Plan_Object for a polymorphic field', () => {
    const task = [ref('WhatId', ['Account', 'Opportunity', 'Case'])]
    const result = classifyLookups(
      [
        { object: 'Task', fields: ['WhatId'] },
        { object: 'Account', fields: [] },
        { object: 'Case', fields: [] },
      ],
      { Task: { source: task, target: task } },
    )
    expect(result.inPlan).toEqual([edge('Task', 'WhatId', 'Account'), edge('Task', 'WhatId', 'Case')])
    expect(result.external).toEqual([])
  })

  it('reads deferrable from the target field: nillable and not master-detail', () => {
    const source = [ref('A__c', ['P']), ref('B__c', ['P']), ref('C__c', ['P'])]
    const target = [
      ref('A__c', ['P'], { relationshipOrder: 0 }),
      ref('B__c', ['P'], { nillable: false }),
      ref('C__c', ['P']),
    ]
    const result = classifyLookups(
      [
        { object: 'P', fields: [] },
        { object: 'C', fields: ['A__c', 'B__c', 'C__c', 'Missing__c'] },
      ],
      { C: { source, target } },
    )
    expect(result.inPlan.map((e) => [e.field, e.deferrable])).toEqual([
      ['A__c', false],
      ['B__c', false],
      ['C__c', true],
    ])
  })
})

describe('planLoadOrder', () => {
  it('puts parents first and breaks ties by plan order (R3.2)', () => {
    const result = planLoadOrder(
      ['Contact', 'Opportunity', 'Account', 'Lead'],
      [edge('Contact', 'AccountId', 'Account'), edge('Opportunity', 'AccountId', 'Account')],
    )
    // Each step takes the earliest ready object in plan order: Contact becomes ready once Account is placed.
    expect(result).toEqual({
      ok: true,
      order: ['Account', 'Contact', 'Opportunity', 'Lead'],
      deferred: [],
      mapped: new Set(['Account']),
    })
  })

  it('defers a self lookup (R3.3)', () => {
    const self = edge('Account', 'ParentId', 'Account')
    const result = planLoadOrder(['Account'], [self])
    expect(result).toEqual({ ok: true, order: ['Account'], deferred: [self], mapped: new Set(['Account']) })
  })

  it('defers only the deferrable edges of a multi-object cycle and keeps the rest ordered', () => {
    const required = edge('B', 'A__c', 'A', false)
    const optional = edge('A', 'B__c', 'B', true)
    const outside = edge('C', 'A__c', 'A', true)
    const result = planLoadOrder(['C', 'B', 'A'], [required, optional, outside])
    expect(result).toEqual({
      ok: true,
      order: ['A', 'C', 'B'],
      deferred: [optional],
      mapped: new Set(['A', 'B']),
    })
  })

  it('rejects a cycle of master-detail or required fields and names it (R3.4)', () => {
    const ab = edge('A', 'B__c', 'B', false)
    const ba = edge('B', 'A__c', 'A', false)
    const result = planLoadOrder(['A', 'B'], [ab, ba, edge('A', 'Other__c', 'B', true)])
    expect(result).toEqual({ ok: false, cycle: [ab, ba] })
    const error = planCycleError([ab, ba])
    expect(error.code).toBe('plan_cycle')
    expect(error.message).toContain('A.B__c -> B, B.A__c -> A')
  })

  it('ignores edges to objects outside the list', () => {
    expect(planLoadOrder(['A'], [edge('A', 'X__c', 'X', false)])).toEqual({
      ok: true,
      order: ['A'],
      deferred: [],
      mapped: new Set(),
    })
  })
})

describe('mappedObjects', () => {
  it('collects every edge target, deferred or not', () => {
    expect(mappedObjects([edge('A', 'f', 'B'), edge('B', 'g', 'B', false), edge('C', 'h', 'B')])).toEqual(new Set(['B']))
  })
})
