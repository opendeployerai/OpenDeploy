import { describe, expect, it } from 'vitest'
import { applyChangeFilters, DEFAULT_CHANGE_FILTERS } from '../change-filters'
import type { SourceChange } from '../deployment-types'
import {
  componentNameParts,
  namespaceFilterOptions,
  namespacesForFilterValue,
  NO_NAMESPACE_VALUE,
  type NamespaceFields,
} from './namespace-view'

function change(name: string, fields: NamespaceFields = {}): SourceChange & NamespaceFields {
  return {
    id: `ApexClass:${name}`,
    type: 'ApexClass',
    name,
    modifiedBy: 'Priya S.',
    lastModified: '2026-01-01T00:00:00.000Z',
    kind: 'changed',
    ...fields,
  }
}

const changes = [
  change('CHANNEL_ORDERS__OrderService', { namespace: 'CHANNEL_ORDERS', displayName: 'OrderService', installed: true }),
  change('myns__Invoice', { namespace: 'myns', displayName: 'Invoice', installed: false }),
  change('AccountHandler', { namespace: null, displayName: 'AccountHandler', installed: false }),
]

describe('componentNameParts', () => {
  it('uses the Display_Name and keeps the full name for the tooltip', () => {
    expect(componentNameParts(changes[1])).toEqual({ fullName: 'myns__Invoice', displayName: 'Invoice', namespace: 'myns' })
  })

  it('falls back to the full name when the change has no namespace fields', () => {
    expect(componentNameParts(change('Legacy'))).toEqual({ fullName: 'Legacy', displayName: 'Legacy', namespace: null })
  })
})

describe('namespaceFilterOptions', () => {
  it('lists "No namespace" first and then each namespace with its count', () => {
    const counts = new Map<string | null, number>([['myns', 2], [null, 3], ['CHANNEL_ORDERS', 1]])
    expect(namespaceFilterOptions(counts)).toEqual([
      { value: NO_NAMESPACE_VALUE, label: 'No namespace', count: 3 },
      { value: 'CHANNEL_ORDERS', label: 'CHANNEL_ORDERS', count: 1 },
      { value: 'myns', label: 'myns', count: 2 },
    ])
    expect(namespacesForFilterValue(NO_NAMESPACE_VALUE)).toEqual([null])
  })
})

describe('applyChangeFilters with namespaces', () => {
  it('matches the search against the full name and the Display_Name', () => {
    const byPrefix = applyChangeFilters(changes, { ...DEFAULT_CHANGE_FILTERS, query: 'myns__inv' })
    const byDisplay = applyChangeFilters(changes, { ...DEFAULT_CHANGE_FILTERS, query: 'orderserv' })
    expect(byPrefix.map((c) => c.id)).toEqual(['ApexClass:myns__Invoice'])
    expect(byDisplay.map((c) => c.id)).toEqual(['ApexClass:CHANNEL_ORDERS__OrderService'])
  })

  it('filters by namespace and by "No namespace"', () => {
    expect(applyChangeFilters(changes, { ...DEFAULT_CHANGE_FILTERS, namespace: 'myns' }).map((c) => c.name)).toEqual([
      'myns__Invoice',
    ])
    expect(
      applyChangeFilters(changes, { ...DEFAULT_CHANGE_FILTERS, namespace: NO_NAMESPACE_VALUE }).map((c) => c.name),
    ).toEqual(['AccountHandler'])
  })

  it('sorts by Display_Name', () => {
    expect(applyChangeFilters(changes, DEFAULT_CHANGE_FILTERS).map((c) => c.displayName)).toEqual([
      'AccountHandler',
      'Invoice',
      'OrderService',
    ])
  })
})
