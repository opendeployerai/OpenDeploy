import { describe, expect, it } from 'vitest'
import { buildCountQuery, buildExportQuery, checkFilter, checkSoqlFilter } from './filter'

const account = { name: 'Account', fields: [{ name: 'Id' }, { name: 'Name' }, { name: 'Industry' }, { name: 'Code__c' }] }

describe('checkSoqlFilter', () => {
  it('accepts ordinary conditions, including forbidden words and ";" inside strings', () => {
    expect(checkSoqlFilter("Industry = 'Tech' AND (Name LIKE 'A%' OR Name IN ('x', 'y'))")).toEqual({ ok: true })
    expect(checkSoqlFilter("Name = 'SELECT Id FROM User; LIMIT 1'")).toEqual({ ok: true })
    expect(checkSoqlFilter("Name = 'O\\'Brien \\\\'")).toEqual({ ok: true })
    expect(checkSoqlFilter('Formerly__c = true AND Information__c != null')).toEqual({ ok: true })
    expect(checkSoqlFilter('')).toEqual({ ok: true })
  })

  it.each([
    ["Name = 'a'; DELETE"],
    ['Id IN (SELECT AccountId FROM Contact)'],
    ["Name = 'a' order by Name"],
    ["Name = 'a' LIMIT 5"],
    ['Name = null OFFSET 3'],
    ['Name = null FOR UPDATE'],
    ['Name = null WITH SECURITY_ENFORCED'],
    ['Name = null GROUP BY Name'],
    ['Name = null HAVING COUNT(Id) > 1'],
    ['TYPEOF What'],
    ["Name = 'unterminated"],
    ["Name = 'ends with backslash\\"],
    ['(Name = null'],
    ['Name = null)'],
    [') AND ('],
  ])('rejects %s', (cond) => {
    const r = checkSoqlFilter(cond)
    expect(r.ok).toBe(false)
  })

  it('rejects conditions over 4,000 characters', () => {
    expect(checkSoqlFilter('a'.repeat(4001)).ok).toBe(false)
    expect(checkSoqlFilter('a'.repeat(4000)).ok).toBe(true)
  })
})

describe('checkFilter limit', () => {
  it('accepts limits 1 to 10,000,000 and null', () => {
    expect(checkFilter({ condition: null, limit: null }).ok).toBe(true)
    expect(checkFilter({ condition: null, limit: 1 }).ok).toBe(true)
    expect(checkFilter({ condition: null, limit: 10_000_000 }).ok).toBe(true)
  })
  it('rejects out-of-range and non-integer limits', () => {
    for (const limit of [0, -1, 10_000_001, 1.5, Number.NaN]) {
      expect(checkFilter({ condition: null, limit }).ok).toBe(false)
    }
  })
})

describe('buildExportQuery', () => {
  it('builds the query with Id first, the condition in parentheses, and the limit', () => {
    expect(buildExportQuery('Account', ['Name', 'Code__c'], { condition: "Industry = 'Tech'", limit: 500 }, account)).toEqual({
      ok: true,
      value: "SELECT Id, Name, Code__c FROM Account WHERE (Industry = 'Tech') LIMIT 500",
    })
  })

  it('omits WHERE and LIMIT when absent and lists Id once', () => {
    expect(buildExportQuery('Account', ['Id', 'Name', 'Name'], { condition: '  ', limit: null }, account)).toEqual({
      ok: true,
      value: 'SELECT Id, Name FROM Account',
    })
  })

  it('refuses names not in the describe', () => {
    const f = buildExportQuery('Account', ['Name', 'Secret__c'], { condition: null, limit: null }, account)
    expect(f.ok === false && f.error.code).toBe('unknown_field')
    const o = buildExportQuery('Contact', ['Name'], { condition: null, limit: null }, account)
    expect(o.ok === false && o.error.code).toBe('unknown_object')
    const inj = buildExportQuery('Account', ['Name FROM User'], { condition: null, limit: null }, account)
    expect(inj.ok).toBe(false)
  })

  it('refuses a filter that fails the guard', () => {
    const r = buildExportQuery('Account', ['Name'], { condition: 'Name = null) OR (Id != null', limit: null }, account)
    expect(r.ok === false && r.error.code).toBe('invalid_filter') // ")" closes before any "("
    const bad = buildExportQuery('Account', ['Name'], { condition: 'Name = null LIMIT 1', limit: null }, account)
    expect(bad.ok === false && bad.error.code).toBe('invalid_filter')
  })
})

describe('buildCountQuery', () => {
  it('builds a COUNT() query with the condition', () => {
    expect(buildCountQuery('Account', { condition: 'Name != null', limit: 10 }, account)).toEqual({
      ok: true,
      value: 'SELECT COUNT() FROM Account WHERE (Name != null)',
    })
    expect(buildCountQuery('Account', { condition: null, limit: null }, account)).toEqual({
      ok: true,
      value: 'SELECT COUNT() FROM Account',
    })
  })

  it('refuses unknown objects and bad filters', () => {
    expect(buildCountQuery('User', { condition: null, limit: null }, account).ok).toBe(false)
    expect(buildCountQuery('Account', { condition: 'a; b', limit: null }, account).ok).toBe(false)
  })
})
