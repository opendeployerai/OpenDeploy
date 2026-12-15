import { describe, expect, it } from 'vitest'
import { bindQuery, matchesWhere, parseSoql, SoqlError, type QueryField } from './sample-soql'

const FIELDS: QueryField[] = [
  { name: 'Id', type: 'id' },
  { name: 'Name', type: 'string' },
  { name: 'Amount', type: 'currency' },
  { name: 'IsPrivate', type: 'boolean' },
  { name: 'CloseDate', type: 'date' },
  { name: 'CreatedDate', type: 'datetime' },
  { name: 'AccountId', type: 'reference' },
]
const TYPES = new Map(FIELDS.map((f) => [f.name, f.type]))
const typeOf = (name: string) => TYPES.get(name) ?? 'string'

function where(cond: string) {
  const bound = bindQuery(parseSoql(`SELECT Id FROM Opportunity WHERE ${cond}`), 'Opportunity', FIELDS)
  return (row: Record<string, string>) => matchesWhere(bound.where!, row, typeOf)
}

const row = {
  Id: '006S000000000001AB',
  Name: 'Acme deal',
  Amount: '2500',
  IsPrivate: 'false',
  CloseDate: '2026-03-04',
  CreatedDate: '2025-01-06T09:00:00.000Z',
  AccountId: '',
}

describe('parseSoql', () => {
  it('parses the export and count query forms the Data_Migrator builds', () => {
    expect(parseSoql("SELECT Id, Name FROM Account WHERE (Name = 'x') LIMIT 5")).toMatchObject({
      object: 'Account',
      select: ['Id', 'Name'],
      limit: 5,
    })
    expect(parseSoql('SELECT COUNT() FROM Account')).toEqual({ object: 'Account', select: 'count', where: null, limit: null })
  })

  it('rejects what sample mode does not support', () => {
    expect(() => parseSoql('SELECT Account.Name FROM Contact')).toThrow(SoqlError)
    expect(() => parseSoql('SELECT Id FROM Contact WHERE CreatedDate = LAST_N_DAYS:3')).toThrow(SoqlError)
    expect(() => parseSoql("SELECT Id FROM Contact WHERE Name = 'x")).toThrow(SoqlError)
    expect(() => parseSoql('SELECT Id FROM Contact ORDER BY Name')).toThrow(SoqlError)
  })
})

describe('bindQuery', () => {
  it('uses the describe spelling and rejects unknown fields and mistyped literals', () => {
    expect(bindQuery(parseSoql('SELECT id, NAME FROM Opportunity'), 'Opportunity', FIELDS).select).toEqual(['Id', 'Name'])
    expect(() => where("Missing__c = 'x'")).toThrow(/No such column/)
    expect(() => where("Amount = 'x'")).toThrow(/incorrect type/)
    expect(() => where('CloseDate = 2026-01-01T00:00:00Z')).toThrow(/incorrect type/)
    expect(() => where('IsPrivate > true')).toThrow(SoqlError)
  })
})

describe('matchesWhere', () => {
  it('compares by field type', () => {
    expect(where("name = 'ACME DEAL'")(row)).toBe(true)
    expect(where('Amount >= 2500 AND Amount < 2500.01')(row)).toBe(true)
    expect(where('IsPrivate = false')(row)).toBe(true)
    expect(where('CloseDate > 2026-03-01')(row)).toBe(true)
    expect(where('CreatedDate < 2025-01-06T10:00:00+01:00')(row)).toBe(false)
    expect(where("Id = '006S000000000001'")(row)).toBe(true)
  })

  it('handles null, LIKE, IN, NOT, and precedence', () => {
    expect(where('AccountId = null')(row)).toBe(true)
    expect(where("AccountId != null OR Name LIKE 'acme%'")(row)).toBe(true)
    expect(where("Name LIKE 'a_me d%'")(row)).toBe(true)
    expect(where("Name IN ('x', 'Acme deal')")(row)).toBe(true)
    expect(where("Name NOT IN ('Acme deal')")(row)).toBe(false)
    expect(where("NOT (Name = 'x') AND Amount = 2500")(row)).toBe(true)
    // AND binds tighter than OR.
    expect(where("Name = 'x' AND Amount = 1 OR Amount = 2500")(row)).toBe(true)
    expect(where("Amount > 1 AND AccountId = 'x'")(row)).toBe(false)
  })
})
