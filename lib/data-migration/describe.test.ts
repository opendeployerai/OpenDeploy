import { describe, expect, it } from 'vitest'
import {
  comparedFields,
  DescribeParseError,
  fieldSelection,
  isCompatible,
  offeredObjects,
  parseFieldDescribe,
  parseSObjectList,
  parseSObjectSummary,
  preselectedFields,
  type FieldInfo,
  type SObjectSummary,
} from './describe'

/** Trimmed `sf sobject describe --sobject Contact --json` result. */
const CONTACT_DESCRIBE = {
  name: 'Contact',
  label: 'Contact',
  createable: true,
  queryable: true,
  fields: [
    { name: 'Id', type: 'id', length: 18, createable: false, updateable: false, nillable: false, externalId: false, referenceTo: [], relationshipOrder: null },
    { name: 'LastName', type: 'string', length: 80, createable: true, updateable: true, nillable: false, externalId: false, referenceTo: [], relationshipOrder: null },
    { name: 'AccountId', type: 'reference', length: 18, createable: true, updateable: true, nillable: true, externalId: false, referenceTo: ['Account'], relationshipOrder: null },
    { name: 'Legacy_Id__c', type: 'string', length: 40, createable: true, updateable: true, nillable: true, externalId: true, referenceTo: [], relationshipOrder: null },
    { name: 'Score__c', type: 'double', length: 0, createable: true, updateable: true, nillable: true, externalId: false, referenceTo: [], relationshipOrder: null },
    { name: 'Parent__c', type: 'reference', length: 18, createable: true, updateable: true, nillable: false, externalId: false, referenceTo: ['Account'], relationshipOrder: 0 },
    { name: 'bad name', type: 'string' },
  ],
}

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

function obj(name: string, createable = true, queryable = true): SObjectSummary {
  return { name, label: name, createable, queryable }
}

describe('parsers', () => {
  it('parses the sobject list and drops invalid and duplicate names', () => {
    expect(parseSObjectList(['Account', 'Contact', 'Account', '', 'bad name', 7])).toEqual(['Account', 'Contact'])
  })

  it('rejects a non-array sobject list', () => {
    expect(() => parseSObjectList({ records: [] })).toThrow(DescribeParseError)
  })

  it('parses the object summary', () => {
    expect(parseSObjectSummary(CONTACT_DESCRIBE)).toEqual({ name: 'Contact', label: 'Contact', createable: true, queryable: true })
    expect(parseSObjectSummary({ ...CONTACT_DESCRIBE, custom: false })).toEqual({
      name: 'Contact',
      label: 'Contact',
      custom: false,
      createable: true,
      queryable: true,
    })
    expect(() => parseSObjectSummary({ label: 'x' })).toThrow(DescribeParseError)
  })

  it('parses field describes', () => {
    const fields = parseFieldDescribe(CONTACT_DESCRIBE)
    expect(fields.map((f) => f.name)).toEqual(['Id', 'LastName', 'AccountId', 'Legacy_Id__c', 'Score__c', 'Parent__c'])
    expect(fields.find((f) => f.name === 'Score__c')?.length).toBeNull()
    expect(fields.find((f) => f.name === 'LastName')?.length).toBe(80)
    expect(fields.find((f) => f.name === 'Legacy_Id__c')?.externalId).toBe(true)
    expect(fields.find((f) => f.name === 'AccountId')).toMatchObject({ referenceTo: ['Account'], relationshipOrder: null })
    expect(fields.find((f) => f.name === 'Parent__c')?.relationshipOrder).toBe(0)
  })

  it('rejects a describe without fields', () => {
    expect(() => parseFieldDescribe({ name: 'Contact' })).toThrow(DescribeParseError)
  })
})

describe('offeredObjects', () => {
  it('keeps objects in both lists, queryable in source and createable in target', () => {
    const src = [obj('Account'), obj('Contact', true, false), obj('Lead'), obj('Case')]
    const tgt = [obj('Account'), obj('Contact'), obj('Lead', false), obj('Opportunity')]
    expect(offeredObjects(src, tgt).map((o) => o.name)).toEqual(['Account'])
  })

  it('removes fixed exclusions and excluded suffixes', () => {
    const names = ['User', 'RecordType', 'Document', 'Cfg__mdt', 'Evt__e', 'Big__b', 'Ext__x', 'AccountHistory', 'AccountShare', 'AccountFeed', 'Widget__c']
    const list = names.map((n) => obj(n))
    expect(offeredObjects(list, list).map((o) => o.name)).toEqual(['Widget__c'])
  })
})

describe('isCompatible', () => {
  it('accepts the same type and the table entries', () => {
    expect(isCompatible(field('A', 'date'), field('A', 'date'))).toBe(true)
    expect(isCompatible(field('A', 'email'), field('A', 'textarea'))).toBe(true)
    expect(isCompatible(field('A', 'int'), field('A', 'currency'))).toBe(true)
    expect(isCompatible(field('A', 'textarea'), field('A', 'string'))).toBe(false)
    expect(isCompatible(field('A', 'date'), field('A', 'datetime'))).toBe(false)
  })

  it('needs overlapping referenceTo lists for references', () => {
    expect(isCompatible(field('A', 'reference', { referenceTo: ['Account', 'Lead'] }), field('A', 'reference', { referenceTo: ['Lead'] }))).toBe(true)
    expect(isCompatible(field('A', 'reference', { referenceTo: ['Account'] }), field('A', 'reference', { referenceTo: ['Lead'] }))).toBe(false)
    expect(isCompatible(field('A', 'reference', { referenceTo: ['Account'] }), field('A', 'string'))).toBe(false)
  })
})

describe('fieldSelection', () => {
  const src = [
    field('Id', 'id', { createable: false }),
    field('Name', 'string'),
    field('Email', 'email'),
    field('Formula__c', 'string'),
    field('Amount__c', 'string'),
    field('Only_Source__c', 'string'),
  ]
  const tgt = [
    field('Id', 'id', { createable: false }),
    field('Name', 'string'),
    field('Email', 'string'),
    field('Formula__c', 'string', { createable: false }),
    field('Amount__c', 'double'),
    field('Only_Target__c', 'string'),
  ]
  const selection = fieldSelection(src, tgt)
  const statusOf = (name: string) => selection.find((e) => e.name === name)

  it('gives every field one status with a reason', () => {
    expect(selection.map((e) => [e.name, e.status])).toEqual([
      ['Amount__c', 'incompatible'],
      ['Email', 'selectable'],
      ['Formula__c', 'not_createable'],
      ['Id', 'not_createable'],
      ['Name', 'selectable'],
      ['Only_Source__c', 'source_only'],
      ['Only_Target__c', 'target_only'],
    ])
    expect(statusOf('Email')?.reason).toBeNull()
    expect(statusOf('Amount__c')?.reason).toContain('string')
    expect(statusOf('Formula__c')?.reason).toContain('not createable')
    expect(statusOf('Only_Source__c')?.reason).toContain('target org')
  })

  it('preselects selectable fields except Id', () => {
    const withCreateableId = fieldSelection([field('Id', 'id'), field('Name', 'string')], [field('Id', 'id'), field('Name', 'string')])
    expect(preselectedFields(withCreateableId)).toEqual(['Name'])
    expect(preselectedFields(selection)).toEqual(['Email', 'Name'])
  })

  it('lists compared fields regardless of createable', () => {
    expect(comparedFields(selection)).toEqual(['Email', 'Formula__c', 'Id', 'Name'])
  })
})
