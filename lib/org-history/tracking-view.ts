/**
 * Browser-safe helpers for the tracking sheet in environment settings and the
 * "Track selected" action of the change selection screen (R8.1 to R8.5, R9.8,
 * R10.1, R10.10, R10.11). Client components import this module, so it holds
 * only types and pure functions.
 */
import { parseChangeId } from '../salesforce/args'
import { isSupportedMetadataType, SUPPORTED_METADATA_TYPES } from '../salesforce/metadata-types'
import {
  TRACKING_INTERVAL_MAX_MINUTES,
  TRACKING_INTERVAL_MIN_MINUTES,
  type OrgSyncKind,
  type OrgSyncStatus,
} from '../storage/types'
import { isTracked, type TrackingSelection } from './selection'
import type { SyncRecord, TrackingStatus } from './tracker'

export { TRACKING_INTERVAL_MAX_MINUTES, TRACKING_INTERVAL_MIN_MINUTES }
export type { SyncRecord, TrackingSelection, TrackingStatus }

/** The metadata types offered as chips, in the order the Change_Finder lists them. */
export const TRACKABLE_TYPES: readonly string[] = SUPPORTED_METADATA_TYPES

export type TrackingResponse = { tracking: TrackingStatus }
export type SyncResponse = { sync: SyncRecord }

export function trackingEndpoint(envId: string): string {
  return `/api/environments/${encodeURIComponent(envId)}/tracking`
}

/** What the sheet edits before it is saved with `PUT /tracking`. */
export type TrackingDraft = {
  enabled: boolean
  /** The interval as typed, checked with `parseIntervalInput` on save. */
  intervalText: string
  selection: TrackingSelection
}

export function draftFromStatus(status: TrackingStatus): TrackingDraft {
  return {
    enabled: status.enabled,
    intervalText: String(status.intervalMinutes),
    selection: {
      all: status.selection.all,
      types: [...status.selection.types],
      components: [...status.selection.components],
    },
  }
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  const set = new Set(a)
  return b.every((value) => set.has(value))
}

/** True when the draft differs from the saved settings. */
export function isDraftChanged(draft: TrackingDraft, status: TrackingStatus): boolean {
  return (
    draft.enabled !== status.enabled ||
    draft.intervalText.trim() !== String(status.intervalMinutes) ||
    draft.selection.all !== status.selection.all ||
    !sameSet(draft.selection.types, status.selection.types) ||
    !sameSet(draft.selection.components, status.selection.components)
  )
}

export type IntervalInput = { ok: true; minutes: number } | { ok: false; message: string }

/** Checks the interval typed in the sheet before it is sent (R10.1). */
export function parseIntervalInput(text: string): IntervalInput {
  const trimmed = text.trim()
  const rule = `Enter a whole number of minutes from ${TRACKING_INTERVAL_MIN_MINUTES} to ${TRACKING_INTERVAL_MAX_MINUTES.toLocaleString('en-US')}.`
  if (!/^\d+$/.test(trimmed)) return { ok: false, message: rule }
  const minutes = Number(trimmed)
  if (
    !Number.isSafeInteger(minutes) ||
    minutes < TRACKING_INTERVAL_MIN_MINUTES ||
    minutes > TRACKING_INTERVAL_MAX_MINUTES
  ) {
    return { ok: false, message: rule }
  }
  return { ok: true, minutes }
}

/** True for a `Type:FullName` id whose type is a supported metadata type (R8.2, R8.5). */
export function isTrackableComponentId(id: string): boolean {
  const parsed = parseChangeId(id)
  return parsed !== null && isSupportedMetadataType(parsed.type)
}

export type ComponentInput = { valid: string[]; invalid: string[] }

/**
 * Splits text typed into the "Add by id" field on commas and new lines and
 * sorts the entries into valid `Type:FullName` ids of a supported type and
 * rejected ones (R8.5). Duplicates are dropped.
 */
export function parseComponentInput(text: string): ComponentInput {
  const entries = [
    ...new Set(
      text
        .split(/[\n,]/)
        .map((entry) => entry.trim())
        .filter((entry) => entry !== ''),
    ),
  ]
  return {
    valid: entries.filter(isTrackableComponentId),
    invalid: entries.filter((entry) => !isTrackableComponentId(entry)),
  }
}

/** Adds or removes a whole metadata type. */
export function toggleType(selection: TrackingSelection, type: string): TrackingSelection {
  const types = selection.types.includes(type)
    ? selection.types.filter((t) => t !== type)
    : [...selection.types, type]
  return { ...selection, types }
}

/** Adds or removes one component id. */
export function toggleComponent(selection: TrackingSelection, id: string): TrackingSelection {
  const components = selection.components.includes(id)
    ? selection.components.filter((c) => c !== id)
    : [...selection.components, id]
  return { ...selection, components }
}

/**
 * Adds component ids to a selection (R8.4). Ids that are not trackable or are
 * already covered by "All supported metadata", a selected type, or the
 * component list are skipped; `added` lists the ids that were new.
 */
export function addComponents(
  selection: TrackingSelection,
  ids: readonly string[],
): { selection: TrackingSelection; added: string[] } {
  const added: string[] = []
  for (const id of ids) {
    if (!isTrackableComponentId(id)) continue
    if (isTracked(selection, id) || added.includes(id)) continue
    added.push(id)
  }
  return { selection: { ...selection, components: [...selection.components, ...added] }, added }
}

/**
 * The number of listed components a selection covers. With
 * `{ all: true }` this is the live count shown next to "All supported
 * metadata" before it is saved (R8.3). Deleted components are not counted.
 */
export function coveredCount(
  selection: TrackingSelection,
  changes: readonly { id: string; kind?: string }[],
): number {
  const ids = new Set<string>()
  for (const change of changes) {
    if (change.kind === 'deleted') continue
    if (isTracked(selection, change.id)) ids.add(change.id)
  }
  return ids.size
}

export const SYNC_KIND_LABELS: Record<OrgSyncKind, string> = {
  initial: 'First sync',
  scheduled: 'Scheduled',
  manual: 'Sync now',
  full: 'Full resync',
  pre_compare: 'Before comparison',
}

export const SYNC_STATUS_LABELS: Record<OrgSyncStatus, string> = {
  running: 'Running',
  succeeded: 'Succeeded',
  failed: 'Failed',
}

function plural(count: number, word: string): string {
  return `${count} ${count === 1 ? word : `${word}s`}`
}

/** "3 components changed · 1 deleted", or "No changes" (R9.9). */
export function describeSyncCounts(sync: Pick<SyncRecord, 'status' | 'changedCount' | 'deletedCount'>): string {
  if (sync.status === 'running') return 'In progress'
  const parts: string[] = []
  if (sync.changedCount > 0) parts.push(`${plural(sync.changedCount, 'component')} changed`)
  if (sync.deletedCount > 0) parts.push(`${sync.deletedCount} deleted`)
  return parts.length > 0 ? parts.join(' · ') : 'No changes'
}

/** A short description of the saved selection, for the sheet's description line. */
export function describeSelection(selection: TrackingSelection): string {
  if (selection.all) return 'All supported metadata'
  const parts: string[] = []
  if (selection.types.length > 0) parts.push(plural(selection.types.length, 'type'))
  if (selection.components.length > 0) parts.push(plural(selection.components.length, 'component'))
  return parts.length > 0 ? parts.join(' and ') : 'Nothing selected'
}

/** True when the selection tracks nothing. */
export function isEmptySelection(selection: TrackingSelection): boolean {
  return !selection.all && selection.types.length === 0 && selection.components.length === 0
}

/** Polling interval for the tracking status: fast while a Sync runs. */
export function trackingRefreshInterval(status: TrackingStatus | undefined): number {
  return status?.running ? 3_000 : 0
}
