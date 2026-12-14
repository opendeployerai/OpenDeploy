import { describe, expect, it } from 'vitest'
import { detectNamespace, displayName, filterChangeList, isInstalledComponent, matchesSearch } from './namespace'

const ctx = { installed: new Set(['sbqq', 'pkg']), own: 'myns' }

describe('detectNamespace', () => {
  it('prefers the CLI namespacePrefix', () => {
    expect(detectNamespace({ type: 'ApexClass', fullName: 'Foo', namespacePrefix: 'abc' }, ctx)).toBe('abc')
  })

  it('detects a known prefix on any dot or slash part, ignoring case', () => {
    expect(detectNamespace({ type: 'CustomField', fullName: 'Account.SBQQ__Discount__c' }, ctx)).toBe('SBQQ')
    expect(detectNamespace({ type: 'LightningComponentBundle', fullName: 'x/myns__cmp' }, ctx)).toBe('myns')
  })

  it('splits Layout names on the first dash', () => {
    expect(detectNamespace({ type: 'Layout', fullName: 'Account-pkg__Special Layout' }, ctx)).toBe('pkg')
    expect(detectNamespace({ type: 'ApexClass', fullName: 'Account-pkg__Special' }, ctx)).toBeNull()
  })

  it('returns null for unknown prefixes and plain custom suffixes', () => {
    expect(detectNamespace({ type: 'CustomObject', fullName: 'other__Thing__c' }, ctx)).toBeNull()
    expect(detectNamespace({ type: 'CustomObject', fullName: 'Invoice__c', namespacePrefix: '' }, ctx)).toBeNull()
  })
})

describe('isInstalledComponent', () => {
  it('is true for installed manageable states', () => {
    for (const state of ['installed', 'installedEditable', 'deprecated', 'deprecatedEditable']) {
      expect(isInstalledComponent({ manageableState: state, namespace: null }, ctx)).toBe(true)
    }
    expect(isInstalledComponent({ manageableState: 'unmanaged', namespace: null }, ctx)).toBe(false)
  })

  it('is true for an installed namespace but not the own namespace', () => {
    expect(isInstalledComponent({ namespace: 'SBQQ' }, ctx)).toBe(true)
    expect(isInstalledComponent({ namespace: 'myns' }, { installed: new Set(['myns']), own: 'myns' })).toBe(false)
    expect(isInstalledComponent({ manageableState: 'installed', namespace: 'myns' }, ctx)).toBe(true)
  })
})

describe('displayName', () => {
  it('strips the prefix at the start of each part and keeps suffixes', () => {
    expect(displayName('CustomField', 'SBQQ__Quote__c.SBQQ__Discount__c', 'sbqq')).toBe('Quote__c.Discount__c')
    expect(displayName('CustomMetadata', 'pkg__Setting__mdt', 'pkg')).toBe('Setting__mdt')
    expect(displayName('Layout', 'pkg__Obj__c-pkg__Main Layout', 'pkg')).toBe('Obj__c-Main Layout')
  })

  it('leaves names unchanged with a null namespace or a mid-part match', () => {
    expect(displayName('ApexClass', 'pkg__Foo', null)).toBe('pkg__Foo')
    expect(displayName('ApexClass', 'Mypkg__Foo', 'pkg')).toBe('Mypkg__Foo')
  })
})

describe('matchesSearch', () => {
  it('matches the full name or the display name, ignoring case', () => {
    const change = { fullName: 'SBQQ__Quote__c', displayName: 'Quote__c' }
    expect(matchesSearch(change, 'sbqq')).toBe(true)
    expect(matchesSearch(change, 'QUOTE')).toBe(true)
    expect(matchesSearch(change, 'invoice')).toBe(false)
    expect(matchesSearch(change, '  ')).toBe(true)
  })
})

describe('filterChangeList', () => {
  const changes = [
    { id: 'a', namespace: null, installed: false },
    { id: 'b', namespace: 'SBQQ', installed: true },
    { id: 'c', namespace: 'myns', installed: false },
    { id: 'd', namespace: null, installed: false },
  ]

  it('hides installed components by default and counts them', () => {
    const result = filterChangeList(changes, { showInstalled: false })
    expect(result.visible.map((c) => c.id)).toEqual(['a', 'c', 'd'])
    expect(result.hiddenInstalledCount).toBe(1)
    expect([...result.namespaceCounts]).toEqual([[null, 2], ['myns', 1]])
  })

  it('shows installed components when asked and filters by namespace', () => {
    const result = filterChangeList(changes, { showInstalled: true, namespaces: [null, 'SBQQ'] })
    expect(result.visible.map((c) => c.id)).toEqual(['a', 'b', 'd'])
    expect(result.hiddenInstalledCount).toBe(0)
    expect(result.namespaceCounts.get('SBQQ')).toBe(1)
  })
})
