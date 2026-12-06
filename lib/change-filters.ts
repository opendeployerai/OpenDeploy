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
  sort: SortId
}

export const DEFAULT_CHANGE_FILTERS: ChangeFilters = {
  query: '',
  type: ALL_FILTER_VALUE,
  modifiedBy: ALL_FILTER_VALUE,
  sort: 'name-asc',
}

export function getUniqueValues(
  changes: SourceChange[],
  pick: (change: SourceChange) => string,
): string[] {
  return [...new Set(changes.map(pick))].sort((a, b) => a.localeCompare(b))
}

function compareBySort(sort: SortId) {
  return (a: SourceChange, b: SourceChange): number => {
    switch (sort) {
      case 'name-asc':
        return a.name.localeCompare(b.name)
      case 'name-desc':
        return b.name.localeCompare(a.name)
      case 'modified':
        return b.lastModified.localeCompare(a.lastModified) || a.name.localeCompare(b.name)
      case 'type':
        return a.type.localeCompare(b.type) || a.name.localeCompare(b.name)
      case 'modifier':
        return a.modifiedBy.localeCompare(b.modifiedBy) || a.name.localeCompare(b.name)
    }
  }
}

export function applyChangeFilters(
  changes: SourceChange[],
  filters: ChangeFilters,
): SourceChange[] {
  const query = filters.query.trim().toLowerCase()

  return changes
    .filter(
      (change) =>
        (filters.type === ALL_FILTER_VALUE || change.type === filters.type) &&
        (filters.modifiedBy === ALL_FILTER_VALUE ||
          change.modifiedBy === filters.modifiedBy) &&
        (query === '' || change.name.toLowerCase().includes(query)),
    )
    .sort(compareBySort(filters.sort))
}
