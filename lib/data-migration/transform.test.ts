import { describe, expect, it } from 'vitest'
import type { FieldInfo } from './describe'
import { exactFingerprint, normalizedFingerprint } from './fingerprint'
import type { Edge } from './graph'
import { buildMatchMap } from './lookups'
import { type TransformInput, buildTransformContext, transformRow } from './transform'

function field(name: string, type: string, extra: Partial<FieldInfo> = {}): FieldInfo {
  return {
    name,
    type,
    length: null,
    createable: true,
    updateable: true,
    nillable: true,
    externalId: false,
    referenceTo: [],
    relationshipOrder: null,
    ...extra,
  }
}

const SRC_ACC = '001000000000001AAA'
const TGT_ACC = '001000000000009AAA'
const SRC_CON = '003000000000001AAA'

const targetFields: FieldInfo[] = [
  field('LastName', 'string', { length: 5, nillable: false }),
  field('Email', 'email', { length: 80 }),
  field('AccountId', 'reference', { referenceTo: ['Account'], nillable: false }),
  field('ReportsToId', 'reference', { referenceTo: ['Contact'] }),
  field('RecordTypeId', 'reference', { referenceTo: ['RecordType'] }),
  field('Amount__c', 'currency'),
]

const edges: Edge[] = [
  { from: 'Contact', field: 'AccountId', to: 'Account', deferrable: false },
  { from: 'Contact', field: 'ReportsToId', to: 'Contact', deferrable: true },
]

function input(overrides: Partial<TransformInput> = {}): TransformInput {
  const ids = new Map([[`Account:${SRC_ACC}`, TGT_ACC]])
  return {
    object: 'Contact',
    fields: ['LastName', 'Email', 'AccountId', 'ReportsToId', 'RecordTypeId', 'Amount__c'],
    targetFields,
    maskingRules: { LastName: { kind: 'scramble' }, Email: { kind: 'masked_email' } },
    lookupRules: { RecordTypeId: { kind: 'match', matchField: 'DeveloperName', fallback: 'fail' } },
    matchMaps: {
      RecordTypeId: buildMatchMap(
        { kind: 'match', matchField: 'DeveloperName', fallback: 'fail' },
        [{ id: '012S', value: 'Partner' }],
        [{ id: '012T', value: 'Partner' }],
      ),
    },
    edges,
    deferred: [edges[1]],
    skipMigrated: true,
    idMap: (object, id) => ids.get(`${object}:${id}`),
    random: () => 0,
    ...overrides,
  }
}

const row = {
  Id: SRC_CON,
  LastName: 'Johnson',
  Email: 'jo@corp.com',
  AccountId: SRC_ACC,
  ReportsToId: '003000000000002AAA',
  RecordTypeId: '012S',
  Amount__c: '1.50',
}

describe('transformRow', () => {
  it('masks, rewrites lookups, blanks deferred lookups, and drops Id', () => {
    const ctx = buildTransformContext(input())
    expect(ctx.header).toEqual(['LastName', 'Email', 'AccountId', 'ReportsToId', 'RecordTypeId', 'Amount__c'])
    expect(ctx.inPlanFields).toEqual(['AccountId', 'ReportsToId'])
    expect(ctx.deferredFields).toEqual(['ReportsToId'])

    const result = transformRow(ctx, row)
    if (result.status !== 'ok') throw new Error(`expected ok, got ${result.status}`)
    // Scramble with random 0 gives 'A' then 'a's, truncated to length 5.
    expect(result.values).toEqual([
      'Aaaaa',
      `masked+${SRC_CON.toLowerCase()}@example.invalid`,
      TGT_ACC,
      '',
      '012T',
      '1.50',
    ])
    expect(result.exact).toBe(exactFingerprint(result.values))
    expect(result.normalized).toBe(normalizedFingerprint(result.values, ctx.types))
    expect(result.pending).toEqual({
      sourceId: SRC_CON,
      srcLookups: { AccountId: SRC_ACC, ReportsToId: '003000000000002AAA' },
      exact: result.exact,
      normalized: result.normalized,
    })
    expect(JSON.stringify(result)).not.toContain('Johnson')
    expect(JSON.stringify(result)).not.toContain('jo@corp.com')
  })

  it('skips rows with an ID_Map entry when skipMigrated is on, and not when off', () => {
    const idMap = (object: string, id: string) => (object === 'Contact' && id === SRC_CON ? 'T' : SRC_ACC === id ? TGT_ACC : null)
    expect(transformRow(buildTransformContext(input({ idMap })), row)).toEqual({
      status: 'skipped',
      sourceId: SRC_CON,
      targetId: 'T',
    })
    expect(transformRow(buildTransformContext(input({ idMap, skipMigrated: false })), row).status).toBe('ok')
  })

  it('fails a row whose required In_Plan_Lookup was not migrated, without leaking masked values', () => {
    const ctx = buildTransformContext(input({ idMap: () => null }))
    const result = transformRow(ctx, row)
    if (result.status !== 'failed') throw new Error('expected failed')
    expect(result.reasons).toEqual([`AccountId: the referenced record ${SRC_ACC} was not migrated.`])
    expect(result.values[0]).toBe('Aaaaa')
    expect(result.srcLookups.AccountId).toBe(SRC_ACC)
    expect(JSON.stringify(result)).not.toContain('Johnson')
  })

  it('leaves a nillable In_Plan_Lookup blank when it was not migrated', () => {
    const ctx = buildTransformContext(input({ deferred: [], idMap: (o, id) => (o === 'Account' && id === SRC_ACC ? TGT_ACC : null) }))
    const result = transformRow(ctx, row)
    if (result.status !== 'ok') throw new Error('expected ok')
    expect(result.values[3]).toBe('')
    expect(result.blanked).toEqual(['ReportsToId'])
  })

  it('applies an External_Lookup fail fallback and a blank fallback', () => {
    const failing = transformRow(buildTransformContext(input()), { ...row, RecordTypeId: '012X' })
    expect(failing.status).toBe('failed')
    if (failing.status === 'failed') expect(failing.reasons[0]).toContain('RecordTypeId')

    const rule = { kind: 'match', matchField: 'DeveloperName', fallback: 'blank' } as const
    const ctx = buildTransformContext(
      input({ lookupRules: { RecordTypeId: rule }, matchMaps: { RecordTypeId: buildMatchMap(rule, [], []) } }),
    )
    const blanked = transformRow(ctx, { ...row, RecordTypeId: '012X' })
    if (blanked.status !== 'ok') throw new Error('expected ok')
    expect(blanked.values[4]).toBe('')
    expect(blanked.blanked).toEqual(['RecordTypeId'])
  })

  it('rewrites a polymorphic lookup through the first referenced object that maps', () => {
    const poly: Edge[] = [
      { from: 'Task', field: 'WhatId', to: 'Account', deferrable: true },
      { from: 'Task', field: 'WhatId', to: 'Opportunity', deferrable: true },
    ]
    const ctx = buildTransformContext({
      ...input(),
      object: 'Task',
      fields: ['WhatId'],
      targetFields: [field('WhatId', 'reference', { referenceTo: ['Account', 'Opportunity'] })],
      maskingRules: {},
      lookupRules: {},
      edges: poly,
      deferred: [],
      idMap: (o, id) => (o === 'Opportunity' && id === '006S' ? '006T' : null),
    })
    const result = transformRow(ctx, { Id: '00T1', WhatId: '006S' })
    expect(result.status === 'ok' && result.values).toEqual(['006T'])
  })

  it('keeps blank lookups blank and reads missing columns as empty', () => {
    const ctx = buildTransformContext(input())
    const result = transformRow(ctx, { Id: SRC_CON, LastName: 'X', AccountId: SRC_ACC })
    if (result.status !== 'ok') throw new Error('expected ok')
    expect(result.values).toEqual(['A', '', TGT_ACC, '', '', ''])
    expect(result.pending.srcLookups).toEqual({ AccountId: SRC_ACC, ReportsToId: '' })
  })
})
