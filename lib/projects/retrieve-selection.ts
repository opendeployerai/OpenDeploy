/** Pure selection and filter helpers for the Retrieve_Panel's Change table (R2.5–R2.9). */

export type PickerChange = {
  id: string
  type: string
  name: string
  deleted: boolean
  lastModifiedDate: string | null
  lastModifiedByName: string | null
}

export type PickerFilter = { query: string; type: string | null }

/** Changes matching the filter, in their original order (R2.5, R2.6). */
export function visibleChanges<T extends PickerChange>(changes: readonly T[], filter: PickerFilter): T[] {
  const needle = filter.query.trim().toLowerCase()
  return changes.filter((change) => {
    if (filter.type !== null && change.type !== filter.type) return false
    if (needle === '') return true
    return change.type.toLowerCase().includes(needle) || change.name.toLowerCase().includes(needle)
  })
}

/** Distinct metadata types in the listing, sorted for the type filter. */
export function changeTypes(changes: readonly PickerChange[]): string[] {
  return [...new Set(changes.map((change) => change.type))].sort((a, b) => a.localeCompare(b))
}

/** State of the header checkbox over the selectable (non-deleted) visible Changes. */
export function headerState(selected: ReadonlySet<string>, visible: readonly PickerChange[]): 'none' | 'some' | 'all' {
  const selectable = visible.filter((change) => !change.deleted)
  const count = selectable.filter((change) => selected.has(change.id)).length
  if (count === 0) return 'none'
  return count === selectable.length ? 'all' : 'some'
}

/** Adds every selectable visible Change; hidden selections are kept (R2.7, R2.9). */
export function selectVisible(selected: ReadonlySet<string>, visible: readonly PickerChange[]): Set<string> {
  const next = new Set(selected)
  for (const change of visible) if (!change.deleted) next.add(change.id)
  return next
}

/** Removes every visible Change; hidden selections are kept (R2.8). */
export function clearVisible(selected: ReadonlySet<string>, visible: readonly PickerChange[]): Set<string> {
  const next = new Set(selected)
  for (const change of visible) next.delete(change.id)
  return next
}

/**
 * A listed Change (`SourceChange` from the changes route, whose last modified
 * fields are `lastModified` and `modifiedBy`) as a table row (R2.3). Blank
 * values become `null` so the table can show a dash.
 */
export function toPickerChange<T extends { id: string; type: string; name: string; kind: string; lastModified?: string; modifiedBy?: string }>(
  change: T,
): T & PickerChange {
  const date = change.lastModified?.trim() ?? ''
  const by = change.modifiedBy?.trim() ?? ''
  return {
    ...change,
    deleted: change.kind === 'deleted',
    lastModifiedDate: date === '' ? null : date,
    lastModifiedByName: by === '' ? null : by,
  }
}

/** Toggles one Change; deleted Changes cannot be selected (R2.9). */
export function toggleChange(selected: ReadonlySet<string>, change: PickerChange): Set<string> {
  const next = new Set(selected)
  if (change.deleted) return next
  if (next.has(change.id)) next.delete(change.id)
  else next.add(change.id)
  return next
}
