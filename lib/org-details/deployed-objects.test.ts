import { describe, expect, it } from 'vitest'
import { deployedObjectNames } from './deployed-objects'

describe('deployedObjectNames (org-metadata-cache R9.2)', () => {
  it('names custom objects and the parents of object child components, once each, in first-seen order', () => {
    expect(
      deployedObjectNames([
        'CustomField:Account.Tier__c',
        'CustomObject:Invoice__c',
        'ValidationRule:Invoice__c.Amount_Positive',
        'RecordType:Case.Support',
        'FieldSet:Contact.Summary',
        'ListView:Lead.Open',
        'CustomField:Account.Region__c',
      ]),
    ).toEqual(['Account', 'Invoice__c', 'Case', 'Contact', 'Lead'])
  })

  it('ignores other types, invalid ids, and child names without a parent', () => {
    expect(
      deployedObjectNames(['ApexClass:Billing', 'Layout:Account-Account Layout', 'CustomField:Tier__c', 'not an id', '']),
    ).toEqual([])
  })

  it('keeps namespaced object names', () => {
    expect(deployedObjectNames(['CustomField:ns__Order__c.ns__Total__c', 'CustomObject:ns__Order__c'])).toEqual([
      'ns__Order__c',
    ])
  })
})
