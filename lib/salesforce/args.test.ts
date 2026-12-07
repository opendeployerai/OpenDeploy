import { describe, expect, it } from 'vitest'
import {
  assertKnownOrg,
  formatChangeId,
  isValidMetadataId,
  parseChangeId,
  UnknownOrgError,
} from './args'

describe('isValidMetadataId', () => {
  it('accepts Type:FullName ids', () => {
    for (const id of [
      'ApexClass:AccountService',
      'CustomField:Account.Region__c',
      'LightningComponentBundle:myCmp',
      'Flow:Lead_Routing-2',
      'Document:Folder/Logo.png',
      'ApexClass:_Private',
    ]) {
      expect(isValidMetadataId(id)).toBe(true)
    }
  })

  it('rejects flags, shell syntax, and malformed ids', () => {
    for (const id of [
      '',
      'ApexClass',
      'ApexClass:',
      ':Name',
      '1Type:Name',
      'ApexClass:-flag',
      '--target-org:x',
      'ApexClass:A B',
      'ApexClass:A;rm',
      'ApexClass:A|b',
      'ApexClass:A&b',
      'ApexClass:$HOME',
      'ApexClass:`x`',
      "ApexClass:'x'",
      'ApexClass:"x"',
      'ApexClass:A\nB',
      'ApexClass:A:B',
    ]) {
      expect(isValidMetadataId(id)).toBe(false)
    }
  })
})

describe('formatChangeId / parseChangeId', () => {
  it('round-trips a change id', () => {
    const id = formatChangeId('CustomField', 'Account.Region__c')
    expect(id).toBe('CustomField:Account.Region__c')
    expect(parseChangeId(id)).toEqual({ type: 'CustomField', fullName: 'Account.Region__c' })
  })

  it('returns null for invalid ids', () => {
    expect(parseChangeId('ApexClass')).toBeNull()
    expect(parseChangeId('ApexClass:-x')).toBeNull()
    expect(parseChangeId('ApexClass:a b')).toBeNull()
  })
})

describe('assertKnownOrg', () => {
  const orgs = [
    { username: 'dev@example.com', alias: 'dev' },
    { username: 'prod@example.com', alias: null },
    { username: 'uat@example.com' },
  ]

  it('accepts a username or alias of an authorized org', () => {
    expect(assertKnownOrg('dev', orgs)).toBe('dev')
    expect(assertKnownOrg('dev@example.com', orgs)).toBe('dev@example.com')
    expect(assertKnownOrg('uat@example.com', orgs)).toBe('uat@example.com')
  })

  it('throws UnknownOrgError for anything else', () => {
    expect(() => assertKnownOrg('qa', orgs)).toThrow(UnknownOrgError)
    expect(() => assertKnownOrg('DEV', orgs)).toThrow(UnknownOrgError)
    expect(() => assertKnownOrg('', orgs)).toThrow(UnknownOrgError)
    expect(() => assertKnownOrg('dev', [])).toThrow(UnknownOrgError)
  })
})
