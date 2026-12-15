import { describe, expect, it } from 'vitest'
import {
  checkTypedConfirmation,
  isSalesforceId,
  validateApexClassName,
  validateCustomDomain,
  validateDuration,
  validateOrgAlias,
  validateSandboxName,
} from './validate'

describe('validateOrgAlias', () => {
  it('accepts a valid alias', () => {
    expect(validateOrgAlias('my-org_1.uat', ['other'])).toEqual({ ok: true, value: 'my-org_1.uat' })
    expect(validateOrgAlias('a'.repeat(80), []).ok).toBe(true)
  })

  it('explains each broken rule', () => {
    expect(validateOrgAlias('', [])).toMatchObject({ ok: false, rule: 'empty', message: 'Enter an alias for the org.' })
    const long = validateOrgAlias('a'.repeat(81), [])
    expect(long).toMatchObject({ ok: false, rule: 'too_long' })
    if (!long.ok) expect(long.message).toContain('at most 80 characters')
    expect(validateOrgAlias('-dev', [])).toMatchObject({
      ok: false,
      rule: 'start',
      message: 'Aliases must start with a letter or digit.',
    })
    expect(validateOrgAlias('dev org', [])).toMatchObject({
      ok: false,
      rule: 'characters',
      message: 'Aliases may contain only letters, digits, underscores, periods, and hyphens.',
    })
    const dup = validateOrgAlias('dev', ['dev'])
    expect(dup).toMatchObject({ ok: false, rule: 'duplicate' })
    if (!dup.ok) expect(dup.message).toContain('"dev"')
  })

  it('compares existing aliases case-sensitively', () => {
    expect(validateOrgAlias('Dev', ['dev']).ok).toBe(true)
  })
})

describe('validateCustomDomain', () => {
  it('accepts My Domain URLs and returns the origin', () => {
    expect(validateCustomDomain('https://acme.my.salesforce.com')).toEqual({
      ok: true,
      value: 'https://acme.my.salesforce.com',
    })
    expect(validateCustomDomain('https://acme--uat.sandbox.my.salesforce.com/')).toEqual({
      ok: true,
      value: 'https://acme--uat.sandbox.my.salesforce.com',
    })
    expect(validateCustomDomain('https://acme.lightning.force.com').ok).toBe(true)
    expect(validateCustomDomain('https://agency.my.salesforce.mil').ok).toBe(true)
  })

  it('explains each broken rule', () => {
    expect(validateCustomDomain('not a url')).toMatchObject({ ok: false, rule: 'invalid' })
    expect(validateCustomDomain('http://acme.my.salesforce.com')).toMatchObject({
      ok: false,
      rule: 'https',
      message: 'The URL must use https.',
    })
    expect(validateCustomDomain('https://user:pw@acme.my.salesforce.com')).toMatchObject({
      ok: false,
      rule: 'credentials',
      message: 'The URL must not contain a user name or password.',
    })
    expect(validateCustomDomain('https://acme.my.salesforce.com?x=1')).toMatchObject({ ok: false, rule: 'query' })
    expect(validateCustomDomain('https://acme.my.salesforce.com#top')).toMatchObject({ ok: false, rule: 'fragment' })
    expect(validateCustomDomain('https://acme.my.salesforce.com/home')).toMatchObject({ ok: false, rule: 'path' })
    const host = validateCustomDomain('https://salesforce.com.evil.example')
    expect(host).toMatchObject({ ok: false, rule: 'host' })
    if (!host.ok) expect(host.message).toBe('The domain must end in .salesforce.com, .force.com, or .salesforce.mil.')
  })

  it('requires a label before the suffix', () => {
    expect(validateCustomDomain('https://salesforce.com')).toMatchObject({ ok: false, rule: 'host' })
    expect(validateCustomDomain('https://evilsalesforce.com')).toMatchObject({ ok: false, rule: 'host' })
    expect(validateCustomDomain('https://127.0.0.1')).toMatchObject({ ok: false, rule: 'host' })
  })
})

describe('validateDuration', () => {
  it('defaults to 7 days and accepts 1 to 30', () => {
    expect(validateDuration()).toEqual({ ok: true, value: 7 })
    expect(validateDuration(null)).toEqual({ ok: true, value: 7 })
    expect(validateDuration(1)).toEqual({ ok: true, value: 1 })
    expect(validateDuration(30)).toEqual({ ok: true, value: 30 })
  })

  it('explains the allowed range', () => {
    for (const bad of [0, 31, -1, 2.5, Number.NaN]) {
      expect(validateDuration(bad)).toEqual({
        ok: false,
        rule: 'range',
        message: 'The duration must be a whole number of days from 1 to 30.',
      })
    }
  })
})

describe('validateApexClassName', () => {
  it('accepts valid names and rejects invalid ones', () => {
    expect(validateApexClassName('AccountServiceTest')).toEqual({ ok: true, value: 'AccountServiceTest' })
    expect(validateApexClassName('A'.repeat(255)).ok).toBe(true)
    expect(validateApexClassName('A'.repeat(256))).toMatchObject({ ok: false, rule: 'format' })
    expect(validateApexClassName('')).toMatchObject({ ok: false, rule: 'format' })
    const bad = validateApexClassName('1Test')
    expect(bad).toMatchObject({ ok: false, rule: 'format' })
    if (!bad.ok) {
      expect(bad.message).toBe(
        '"1Test" is not a valid Apex class name. Use 1 to 255 letters, digits, and underscores, starting with a letter.',
      )
    }
  })
})

describe('validateSandboxName', () => {
  it('accepts a valid new name', () => {
    expect(validateSandboxName('uat2', ['dev'])).toEqual({ ok: true, value: 'uat2' })
    expect(validateSandboxName('a'.repeat(10), []).ok).toBe(true)
  })

  it('explains each broken rule', () => {
    for (const bad of ['', '2uat', 'uat_1', 'a'.repeat(11), "u'at"]) {
      expect(validateSandboxName(bad, [])).toEqual({
        ok: false,
        rule: 'format',
        message: 'Sandbox names must be 1 to 10 letters and digits, starting with a letter.',
      })
    }
    const dup = validateSandboxName('UAT', ['uat'])
    expect(dup).toMatchObject({ ok: false, rule: 'duplicate' })
    if (!dup.ok) expect(dup.message).toContain('"uat"')
  })
})

describe('isSalesforceId', () => {
  it('accepts 15 and 18 character ids only', () => {
    expect(isSalesforceId('0AfXX0000000001')).toEqual({ ok: true, value: '0AfXX0000000001' })
    expect(isSalesforceId('0AfXX0000000001AAA').ok).toBe(true)
    for (const bad of ['0AfXX000000001', '0AfXX0000000001AA', "0AfXX000000000'", '0AfXX0000000001 ']) {
      expect(isSalesforceId(bad)).toEqual({
        ok: false,
        rule: 'format',
        message: 'A Salesforce record id must be 15 or 18 letters and digits.',
      })
    }
  })
})

describe('checkTypedConfirmation', () => {
  it('passes only on an exact match', () => {
    expect(checkTypedConfirmation('uat', 'uat')).toEqual({ ok: true, value: 'uat' })
    for (const typed of ['UAT', ' uat', 'uat ', '']) {
      expect(checkTypedConfirmation(typed, 'uat')).toEqual({
        ok: false,
        rule: 'mismatch',
        message: 'Type uat exactly to confirm.',
      })
    }
  })
})
