/**
 * Browser-safe helpers for the project detail screen (task 18.2).
 * Pure functions only, so they can be tested without a DOM.
 */

import type { LocalChangeClass } from './snapshot'

export const CHANGE_CLASS_LABELS: Record<LocalChangeClass, string> = {
  added: 'Added',
  modified: 'Modified',
  deleted: 'Deleted',
}

const UNKNOWN_PREFIX = 'unknown:'

/** The heading for a Local_Change group: `Type: Name`, or the file path for an unrecognized file (R4.4). */
export function changeHeading(change: { id: string; type: string; fullName: string }): string {
  if (change.id.startsWith(UNKNOWN_PREFIX)) return `Unrecognized file: ${change.id.slice(UNKNOWN_PREFIX.length)}`
  return `${change.type}: ${change.fullName}`
}

/** Per-class counts of component changes. */
export function countByClass(changes: readonly { class: LocalChangeClass }[]): Record<LocalChangeClass, number> {
  const counts: Record<LocalChangeClass, number> = { added: 0, modified: 0, deleted: 0 }
  for (const change of changes) counts[change.class] += 1
  return counts
}

/** One line such as "3 components changed: 1 added, 2 modified, 0 deleted", or the no-change line. */
export function summarizeChanges(changes: readonly { class: LocalChangeClass }[]): string {
  if (changes.length === 0) return 'No local changes.'
  const counts = countByClass(changes)
  const noun = changes.length === 1 ? 'component' : 'components'
  return `${changes.length} ${noun} changed: ${counts.added} added, ${counts.modified} modified, ${counts.deleted} deleted`
}

/** The baseline line above the changes list (R4.1, R4.2). */
export function describeBaseline(
  baseline:
    | { kind: 'retrieve_snapshot'; sourceLabel: string; finishedAt: string }
    | { kind: 'working_tree'; currentBranch: string | null; hasCommits: boolean },
): string {
  if (baseline.kind === 'retrieve_snapshot') {
    return `Compared with the last retrieve from ${baseline.sourceLabel} (${formatTimestamp(baseline.finishedAt)}).`
  }
  if (!baseline.hasCommits) return 'Compared with the Git working tree. There are no commits yet, so every file counts as added.'
  return baseline.currentBranch
    ? `Compared with the Git working tree on ${baseline.currentBranch}.`
    : 'Compared with the Git working tree (detached HEAD).'
}

/** Date and time for display; falls back to the raw text when it is not a date. */
export function formatTimestamp(iso: string): string {
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString()
}

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS

/**
 * A time as relative text, such as "3 minutes ago". Under a minute (and slightly in
 * the future, from clock skew) reads "just now"; units round down. Falls back to the
 * raw text when it is not a date.
 */
export function formatRelativeTime(iso: string, now: number): string {
  const at = Date.parse(iso)
  if (Number.isNaN(at) || Number.isNaN(now)) return iso
  const age = now - at
  const unit = (count: number, name: string) => `${count} ${name}${count === 1 ? '' : 's'} ago`
  if (age < MINUTE_MS) return 'just now'
  if (age < HOUR_MS) return unit(Math.floor(age / MINUTE_MS), 'minute')
  if (age < DAY_MS) return unit(Math.floor(age / HOUR_MS), 'hour')
  return unit(Math.floor(age / DAY_MS), 'day')
}

/** Adds or removes `id` from the selection, keeping the order stable. */
export function toggleId(selected: readonly string[], id: string): string[] {
  return selected.includes(id) ? selected.filter((value) => value !== id) : [...selected, id]
}

/** Case-insensitive filter of the picker list by id, type, or name. */
export function filterChanges<T extends { id: string; type: string; name: string }>(changes: readonly T[], query: string): T[] {
  const needle = query.trim().toLowerCase()
  if (needle === '') return [...changes]
  return changes.filter((change) =>
    [change.id, change.type, change.name].some((value) => value.toLowerCase().includes(needle)),
  )
}

export type RetrieveCheck = { ok: true; body: { sourceEnvId: string; changeIds: string[] } } | { ok: false; message: string }

/** Checks the picker before a retrieve starts and builds the request body (R3.1). */
export function buildRetrieveBody(sourceEnvId: string | null, selected: readonly string[]): RetrieveCheck {
  if (!sourceEnvId) return { ok: false, message: 'Choose a source environment.' }
  if (selected.length === 0) return { ok: false, message: 'Select at least one change to retrieve.' }
  return { ok: true, body: { sourceEnvId, changeIds: [...selected] } }
}
