/**
 * Browser-safe helpers for the Local changes tab (pipeline-project-ux-and-org-tracking R4, R6.3, R6.6).
 * Pure functions only, so they can be tested without a DOM.
 */
import { matchesSearch } from '@/lib/changes/namespace'
import { diffLines, type DiffLine } from '@/lib/line-diff'
import type { LocalChangeClass } from './snapshot'

const UNKNOWN_PREFIX = 'unknown:'

/** A Local_Change as the tab receives it. `namespace` and `displayName` are optional for older responses. */
export type LocalChangeInput = {
  id: string
  type: string
  fullName: string
  class: LocalChangeClass
  files: { path: string; class: LocalChangeClass }[]
  namespace?: string | null
  displayName?: string
}

/** A Local_Change with its Namespace and Display_Name filled in. */
export type LocalChangeRow = LocalChangeInput & { namespace: string | null; displayName: string }

/** Fills in `namespace` (null) and `displayName` (the full name) when the response has none. */
export function toLocalChangeRow(change: LocalChangeInput): LocalChangeRow {
  const namespace = change.namespace ? change.namespace : null
  const displayName = change.displayName && change.displayName !== '' ? change.displayName : change.fullName
  return { ...change, namespace, displayName }
}

/** True for files that map to no supported component (`unknown:<path>`). */
export function isUnrecognized(change: { id: string }): boolean {
  return change.id.startsWith(UNKNOWN_PREFIX)
}

/** The metadata type heading of a group. */
export function groupLabel(type: string): string {
  return type === 'unknown' ? 'Unrecognized files' : type
}

export type LocalChangeGroup<T> = { type: string; changes: T[] }

const compareText = (a: string, b: string): number =>
  a.localeCompare(b, undefined, { sensitivity: 'base' }) || (a < b ? -1 : a > b ? 1 : 0)

/** Groups by metadata type, sorted by type and then Display_Name (R4.1). Unrecognized files come last. */
export function groupLocalChanges<T extends { type: string; displayName: string; id: string }>(
  changes: readonly T[],
): LocalChangeGroup<T>[] {
  const groups = new Map<string, T[]>()
  for (const change of changes) {
    const list = groups.get(change.type) ?? []
    list.push(change)
    groups.set(change.type, list)
  }
  const types = [...groups.keys()].sort((a, b) => {
    if (a === 'unknown' || b === 'unknown') return a === b ? 0 : a === 'unknown' ? 1 : -1
    return compareText(a, b)
  })
  return types.map((type) => ({
    type,
    changes: [...(groups.get(type) ?? [])].sort((a, b) => compareText(a.displayName, b.displayName) || compareText(a.id, b.id)),
  }))
}

export type LocalChangesFilter = {
  text?: string
  /** Metadata types. Empty or absent means every type. */
  types?: readonly string[]
  kinds?: readonly LocalChangeClass[]
  /** Namespaces, `null` for "No namespace". Empty or absent means every namespace. */
  namespaces?: readonly (string | null)[]
}

/**
 * Keeps the changes that satisfy every non-empty filter (R4.4). Text matches the full name or the
 * Display_Name, ignoring case (R6.6). Input order is kept.
 */
export function filterLocalChanges<
  T extends { type: string; fullName: string; displayName: string; class: LocalChangeClass; namespace: string | null },
>(changes: readonly T[], filter: LocalChangesFilter): T[] {
  const text = filter.text ?? ''
  const types = filter.types && filter.types.length > 0 ? new Set(filter.types) : null
  const kinds = filter.kinds && filter.kinds.length > 0 ? new Set(filter.kinds) : null
  const namespaces = filter.namespaces && filter.namespaces.length > 0 ? new Set(filter.namespaces) : null
  return changes.filter(
    (change) =>
      matchesSearch(change, text) &&
      (types === null || types.has(change.type)) &&
      (kinds === null || kinds.has(change.class)) &&
      (namespaces === null || namespaces.has(change.namespace)),
  )
}

/** The metadata types present, sorted, for the type filter. */
export function typeOptions(changes: readonly { type: string }[]): string[] {
  return [...new Set(changes.map((c) => c.type))].sort(compareText)
}

/** Count per Namespace (`null` is "No namespace"), for `namespaceFilterOptions`. */
export function namespaceCounts(changes: readonly { namespace: string | null }[]): Map<string | null, number> {
  const counts = new Map<string | null, number>()
  for (const change of changes) counts.set(change.namespace, (counts.get(change.namespace) ?? 0) + 1)
  return counts
}

/** The changes whose ids are selected, in list order. */
export function selectedChanges<T extends { id: string }>(changes: readonly T[], selected: readonly string[]): T[] {
  const ids = new Set(selected)
  return changes.filter((c) => ids.has(c.id))
}

/** The root-relative file paths of the given changes, without duplicates, for stage and unstage (R4.5). */
export function filePathsOf(changes: readonly { files: { path: string }[] }[]): string[] {
  return [...new Set(changes.flatMap((c) => c.files.map((f) => f.path)))]
}

/** Ids a deployment can include: recognized components only (R4.6). */
export function deployableIds(changes: readonly { id: string }[]): string[] {
  return changes.filter((c) => !isUnrecognized(c)).map((c) => c.id)
}

/** Ids a User_Story commit can include: recognized components that are not deleted (R4.5). */
export function storyIds(changes: readonly { id: string; class: LocalChangeClass }[]): string[] {
  return changes.filter((c) => !isUnrecognized(c) && c.class !== 'deleted').map((c) => c.id)
}

/** Drops selected ids that are no longer in the list, so a refresh cannot leave a stale selection. */
export function pruneSelectedIds(selected: readonly string[], changes: readonly { id: string }[]): string[] {
  const present = new Set(changes.map((c) => c.id))
  return selected.filter((id) => present.has(id))
}

// --- File diffs (GET /api/projects/[id]/files/diff) ---------------------------

/** One side of a file diff, as the route returns it. */
export type DiffSideView =
  | { state: 'text'; text: string }
  | { state: 'absent' }
  | { state: 'binary'; size: number }
  | { state: 'too_large'; size: number }
  | { state: 'unavailable'; message: string }

export type FileDiffView = {
  path: string
  language: string
  baseline: { kind: 'retrieve_snapshot'; sourceLabel: string; finishedAt: string } | { kind: 'git_head' }
  before: DiffSideView
  after: DiffSideView
  changeKind?: LocalChangeClass
}

/** Above this many lines on either side the quadratic line diff is skipped. */
export const MAX_DIFF_LINES = 5000

export type FileDiffDisplay =
  | { kind: 'lines'; lines: DiffLine[] }
  /** Nothing to compare as text; each side's note says why. */
  | { kind: 'notice'; before: string; after: string }

function formatBytes(size: number): string {
  if (size < 1024) return `${size} bytes`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  return `${(size / (1024 * 1024)).toFixed(1)} MB`
}

/** The note shown for a side that has no text. */
export function sideNote(side: DiffSideView): string {
  switch (side.state) {
    case 'text':
      return ''
    case 'absent':
      return 'The file does not exist here.'
    case 'binary':
      return `Binary file (${formatBytes(side.size)}), not shown.`
    case 'too_large':
      return `The file is too large to show (${formatBytes(side.size)}).`
    case 'unavailable':
      return side.message
  }
}

function linesOf(side: DiffSideView): string[] | null {
  if (side.state === 'absent') return []
  if (side.state !== 'text') return null
  if (side.text === '') return []
  const lines = side.text.replace(/\r\n/g, '\n').split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

/**
 * What the Source_Viewer shows for one file (R4.3): a line diff when both sides are text or absent,
 * otherwise a note for each side.
 */
export function fileDiffDisplay(diff: Pick<FileDiffView, 'before' | 'after'>): FileDiffDisplay {
  const before = linesOf(diff.before)
  const after = linesOf(diff.after)
  if (before === null || after === null) return { kind: 'notice', before: sideNote(diff.before), after: sideNote(diff.after) }
  if (before.length > MAX_DIFF_LINES || after.length > MAX_DIFF_LINES) {
    const note = `The file has more than ${MAX_DIFF_LINES} lines, so the differences are not shown.`
    return { kind: 'notice', before: note, after: note }
  }
  return { kind: 'lines', lines: diffLines(before, after) }
}

/** The column headings of a diff. */
export function diffSideLabels(baseline: FileDiffView['baseline']): { before: string; after: string } {
  return {
    before: baseline.kind === 'git_head' ? 'Last commit (HEAD)' : `Last retrieve from ${baseline.sourceLabel}`,
    after: 'Project files',
  }
}

export type DiffMode = 'side_by_side' | 'inline'
