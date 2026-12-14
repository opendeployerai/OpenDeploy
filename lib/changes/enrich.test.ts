import { describe, expect, it } from 'vitest'
import type { SourceChange } from '../deployment-types'
import { createNamespaceContext, EMPTY_NAMESPACE_CONTEXT, enrichChange } from './enrich'

const base = (type: string, name: string): SourceChange => ({
  id: `${type}:${name}`,
  type,
  name,
  modifiedBy: 'Ada',
  lastModified: '2026-01-01T00:00:00.000Z',
  kind: 'changed',
})

describe('createNamespaceContext', () => {
  it('lower-cases and trims prefixes and drops empty ones', () => {
    const ctx = createNamespaceContext([' CHANNEL_ORDERS ', '', 'Pkg'], ' MyNs ')
    expect([...ctx.installed]).toEqual(['channel_orders', 'pkg'])
    expect(ctx.own).toBe('myns')
    expect(createNamespaceContext([], '  ').own).toBeNull()
  })
})

describe('enrichChange', () => {
  const ctx = createNamespaceContext(['CHANNEL_ORDERS'], 'myns')

  it('detects an installed namespace from the full name and keeps the id', () => {
    expect(enrichChange(base('ApexClass', 'CHANNEL_ORDERS__OrderService'), ctx)).toMatchObject({
      id: 'ApexClass:CHANNEL_ORDERS__OrderService',
      namespace: 'CHANNEL_ORDERS',
      displayName: 'OrderService',
      installed: true,
    })
  })

  it('marks the own namespace as not installed', () => {
    expect(enrichChange(base('CustomField', 'Account.myns__Tier__c'), ctx)).toMatchObject({
      namespace: 'myns',
      displayName: 'Account.Tier__c',
      installed: false,
    })
  })

  it('uses the reported namespacePrefix and manageableState without a context', () => {
    const change = enrichChange(base('ApexClass', 'pkg__Helper'), EMPTY_NAMESPACE_CONTEXT, {
      namespacePrefix: 'pkg',
      manageableState: 'installedEditable',
    })
    expect(change).toMatchObject({ namespace: 'pkg', displayName: 'Helper', installed: true })
  })

  it('leaves an unprefixed component unchanged', () => {
    expect(enrichChange(base('ApexClass', 'AccountService'), ctx)).toEqual({
      ...base('ApexClass', 'AccountService'),
      namespace: null,
      displayName: 'AccountService',
      installed: false,
    })
  })
})
