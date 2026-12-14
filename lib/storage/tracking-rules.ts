// Checks shared by MemoryTrackingStore and SqliteTrackingStore before a
// tracking write (migration 5), so both backends refuse the same values with
// the same StorageConstraintError. The migration 5 CHECKs are the backstop.

import { StorageConstraintError } from './errors'
import {
  ORG_SYNCS_RECENT_DEFAULT,
  ORG_SYNCS_RECENT_MAX,
  TRACKING_INTERVAL_MAX_MINUTES,
  TRACKING_INTERVAL_MIN_MINUTES,
  type OrgSync,
  type OrgSyncCommit,
  type OrgSyncKind,
  type OrgSyncOutcome,
  type TrackedComponent,
  type TrackingSelection,
} from './types'

export const ORG_SYNC_KINDS: readonly OrgSyncKind[] = [
  'scheduled',
  'manual',
  'full',
  'pre_compare',
  'initial',
]

function invalid(message: string): StorageConstraintError {
  return new StorageConstraintError('tracking_value_invalid', message)
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string')
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export function assertInterval(minutes: number): void {
  if (
    !Number.isInteger(minutes) ||
    minutes < TRACKING_INTERVAL_MIN_MINUTES ||
    minutes > TRACKING_INTERVAL_MAX_MINUTES
  ) {
    throw new StorageConstraintError(
      'tracking_interval_range',
      `The tracking interval must be a whole number of minutes from ${TRACKING_INTERVAL_MIN_MINUTES} to ${TRACKING_INTERVAL_MAX_MINUTES}.`,
    )
  }
}

/** Shape check only; `validateSelection` in lib/org-history checks the content. */
export function assertSelection(selection: TrackingSelection): TrackingSelection {
  if (
    typeof selection !== 'object' ||
    selection === null ||
    typeof selection.all !== 'boolean' ||
    !isStringArray(selection.types) ||
    !isStringArray(selection.components)
  ) {
    throw invalid('A tracking selection needs `all`, `types`, and `components`.')
  }
  return { all: selection.all, types: [...selection.types], components: [...selection.components] }
}

export function assertComponent(component: Omit<TrackedComponent, 'envId'>): void {
  if (
    typeof component.changeId !== 'string' ||
    component.changeId === '' ||
    typeof component.lastModified !== 'string' ||
    typeof component.lastCommit !== 'string' ||
    !isStringArray(component.paths)
  ) {
    throw invalid(`The tracked component ${String(component.changeId)} has an invalid value.`)
  }
}

export function assertKind(kind: OrgSyncKind): void {
  if (!ORG_SYNC_KINDS.includes(kind)) throw invalid(`Unknown Sync kind ${String(kind)}.`)
}

export function assertOutcome(outcome: OrgSyncOutcome, commit: OrgSyncCommit | undefined): void {
  if (outcome.status !== 'succeeded' && outcome.status !== 'failed') {
    throw invalid('A Sync finishes as succeeded or failed.')
  }
  if (!isCount(outcome.changedCount) || !isCount(outcome.deletedCount)) {
    throw invalid('Sync counts must be whole numbers from 0.')
  }
  if (!isStringArray(outcome.unmappedSections)) {
    throw invalid('Unmapped sections must be a list of strings.')
  }
  if (commit) {
    commit.upsert.forEach(assertComponent)
    if (!isStringArray(commit.remove)) throw invalid('Removed components must be change ids.')
  }
}

export function syncRunningError(running: Pick<OrgSync, 'id' | 'envId'>): StorageConstraintError {
  return new StorageConstraintError(
    'sync_running',
    `A Sync (${running.id}) is already running for the environment ${running.envId}.`,
  )
}

export function environmentUnknownError(envId: string): StorageConstraintError {
  return new StorageConstraintError('environment_unknown', `No environment has the id ${envId}.`)
}

export function recentLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return ORG_SYNCS_RECENT_DEFAULT
  return Math.min(ORG_SYNCS_RECENT_MAX, Math.max(1, Math.floor(limit)))
}

export function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}
