import { matchesSearch } from './changes/namespace'
import {
  ALL_NAMESPACES_VALUE,
  displayNameOf,
  NO_NAMESPACE_VALUE,
  type NamespaceFields,
} from './changes/namespace-view'
import type { SourceChange } from './deployment-types'

export const ALL_FILTER_VALUE = 'all'

export const SORT_OPTIONS = [
  { id: 'name-asc', label: 'Name A–Z' },
  { id: 'name-desc', label: 'Name Z–A' },
  { id: 'modified', label: 'Recently modified' },
  { id: 'type', label: 'Type' },
  { id: 'modifier', label: 'Modified by' },
] as const

export type SortId = (typeof SORT_OPTIONS)[number]['id']

export type ChangeFilters = {
  query: string
  type: string
  modifiedBy: string
  /** `ALL_NAMESPACES_VALUE`, `NO_NAMESPACE_VALUE`, or a Namespace (pipeline-project-ux-and-org-tracking R7.4). */
  namespace: string
  sort: SortId
}

export const DEFAULT_CHANGE_FILTERS: ChangeFilters = {
  query: '',
  type: ALL_FILTER_VALUE,
  modifiedBy: ALL_FILTER_VALUE,
  namespace: ALL_NAMESPACES_VALUE,
  sort: 'name-asc',
}

type FilterableChange = SourceChange & NamespaceFields

export function getUniqueValues<T extends SourceChange>(
  changes: T[],
  pick: (change: T) => string,
): string[] {
  return [...new Set(changes.map(pick))].sort((a, b) => a.localeCompare(b))
}

function compareBySort(sort: SortId) {
  return (a: FilterableChange, b: FilterableChange): number => {
    const byName = displayNameOf(a).localeCompare(displayNameOf(b)) || a.name.localeCompare(b.name)
    switch (sort) {
      case 'name-asc':
        return byName
      case 'name-desc':
        return -byName
      case 'modified':
        return b.lastModified.localeCompare(a.lastModified) || byName
      case 'type':
        return a.type.localeCompare(b.type) || byName
      case 'modifier':
        return a.modifiedBy.localeCompare(b.modifiedBy) || byName
    }
  }
}

function matchesNamespace(change: FilterableChange, value: string): boolean {
  if (value === ALL_NAMESPACES_VALUE) return true
  const namespace = change.namespace ?? null
  return value === NO_NAMESPACE_VALUE ? namespace === null : namespace === value
}

/**
 * Filters by type, modifier, Namespace, and search text, then sorts. The
 * search text matches the full name or the Display_Name (R6.6).
 */
export function applyChangeFilters<T extends FilterableChange>(changes: T[], filters: ChangeFilters): T[] {
  const namespace = filters.namespace ?? ALL_NAMESPACES_VALUE
  return changes
    .filter(
      (change) =>
        (filters.type === ALL_FILTER_VALUE || change.type === filters.type) &&
        (filters.modifiedBy === ALL_FILTER_VALUE ||
          change.modifiedBy === filters.modifiedBy) &&
        matchesNamespace(change, namespace) &&
        matchesSearch({ fullName: change.name, displayName: displayNameOf(change) }, filters.query),
    )
    .sort(compareBySort(filters.sort))
}
