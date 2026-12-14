/**
 * View helpers for the origin chips, "Compare live", and version history in
 * the change source dialog and the review screen (R11.4, R11.5, R12.1 to
 * R12.4). Pure and safe to import from client components.
 */
import { diffLines } from '../line-diff'
import type { ComparisonOrigins, FileComparison, Origin } from '../salesforce/compare'
import { isTracked, type TrackingSelection } from './selection'
import type { HistoryVersion, TrackingStatus } from './tracker'

/** `GET /api/environments/[id]/history?changeId=` (R12.1, R12.4). */
export type HistoryResponse = { changeId: string; tracked: boolean; versions: HistoryVersion[] }

/** `GET /api/environments/[id]/history/version?changeId=&commit=` (R12.2, R12.3). */
export type VersionResponse = { changeId: string; commit: string; files: { path: string; content: string }[] }

/** `GET/PUT /api/environments/[id]/tracking`. */
export type TrackingResponse = { tracking: TrackingStatus }

/** The side version a picker shows when no earlier version is chosen. */
export const CURRENT_VERSION = 'current'

export type Side = 'source' | 'target'

const TIME_FORMAT = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' })
const DATE_TIME_FORMAT = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })

function formatWith(format: Intl.DateTimeFormat, iso: string): string {
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? iso : format.format(date)
}

/** "10:42", the time of day of a Sync. */
export function formatSyncTime(iso: string): string {
  return formatWith(TIME_FORMAT, iso)
}

/** "Mar 4, 2026, 10:42 AM", for version lists. */
export function formatVersionTime(iso: string): string {
  return formatWith(DATE_TIME_FORMAT, iso)
}

/** The chip text for one side: "History · synced 10:42", "Live", or "Project files" (R11.4). */
export function originLabel(origin: Origin, formatTime: (iso: string) => string = formatSyncTime): string {
  switch (origin.kind) {
    case 'history':
      return `History · synced ${formatTime(origin.syncedAt)}`
    case 'live':
      return 'Live'
    case 'project':
      return 'Project files'
  }
}

/** The longer explanation shown as the chip's title, or null when the label says it all. */
export function originDetail(origin: Origin): string | null {
  switch (origin.kind) {
    case 'history':
      return `Read from tracked history as of the Sync at ${formatVersionTime(origin.syncedAt)}.`
    case 'live':
      return origin.reason ? `Retrieved from the org. Tracked history was not used: ${origin.reason}` : 'Retrieved from the org.'
    case 'project':
      return 'Read from the project files on disk.'
  }
}

/** True when either side of any comparison was read from tracked history. */
export function anyHistoryOrigin(origins: readonly (ComparisonOrigins | undefined)[]): boolean {
  return origins.some((o) => o !== undefined && (o.source.kind === 'history' || o.target.kind === 'history'))
}

/** Adds `?live=1` or `&live=1` for "Compare live" (R11.5). */
export function withLive(url: string, live: boolean): string {
  if (!live) return url
  return `${url}${url.includes('?') ? '&' : '?'}live=1`
}

export function historyEndpoint(envId: string, changeId: string): string {
  return `/api/environments/${encodeURIComponent(envId)}/history?changeId=${encodeURIComponent(changeId)}`
}

export function versionEndpoint(envId: string, changeId: string, commit: string): string {
  return `/api/environments/${encodeURIComponent(envId)}/history/version?changeId=${encodeURIComponent(changeId)}&commit=${encodeURIComponent(commit)}`
}

export function trackingEndpoint(envId: string): string {
  return `/api/environments/${encodeURIComponent(envId)}/tracking`
}

export function shortCommit(commit: string): string {
  return commit.slice(0, 7)
}

/** "Mar 4, 2026, 10:42 AM · ada@example.com" for one version (R12.1). */
export function versionLabel(version: HistoryVersion): string {
  const users = version.users.length > 0 ? version.users.join(', ') : 'unknown user'
  return `${formatVersionTime(version.committedAt)} · ${users}`
}

/**
 * Rebuilds one side's files from a comparison's line diffs. The diff moves the
 * target's file onto the source's file, so the source is the `same` and
 * `added` lines and the target is the `same` and `removed` lines. A file that
 * only the other side has is left out.
 */
export function filesOfSide(files: readonly FileComparison[], side: Side): Map<string, string> {
  const skipStatus = side === 'source' ? 'removed' : 'added'
  const skipLine = side === 'source' ? 'removed' : 'added'
  const result = new Map<string, string>()
  for (const file of files) {
    if (file.status === skipStatus) continue
    result.set(
      file.path,
      file.lines
        .filter((line) => line.kind !== skipLine)
        .map((line) => line.text)
        .join('\n'),
    )
  }
  return result
}

export function versionFiles(response: VersionResponse): Map<string, string> {
  return new Map(response.files.map((file) => [file.path, file.content]))
}

/**
 * File-by-file differences from `before` (left) to `after` (right), sorted by
 * path, with the same statuses `compareChange` uses: `added` is only in
 * `after`, `removed` is only in `before`.
 */
export function diffFileMaps(before: Map<string, string>, after: Map<string, string>): FileComparison[] {
  const paths = [...new Set([...before.keys(), ...after.keys()])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  return paths.map((path): FileComparison => {
    const left = before.get(path)
    const right = after.get(path)
    if (left === undefined) return { path, status: 'added', lines: diffLines([], right!.split('\n')) }
    if (right === undefined) return { path, status: 'removed', lines: diffLines(left.split('\n'), []) }
    return {
      path,
      status: left === right ? 'unchanged' : 'modified',
      lines: diffLines(left.split('\n'), right.split('\n')),
    }
  })
}

/**
 * Toggles one version in a two-version selection. Selecting a third version
 * drops the one selected first.
 */
export function toggleVersion(selected: readonly string[], commit: string): string[] {
  if (selected.includes(commit)) return selected.filter((c) => c !== commit)
  return [...selected, commit].slice(-2)
}

/** Orders two selected commits as older and newer by their place in the newest-first list. */
export function orderVersions(
  versions: readonly HistoryVersion[],
  selected: readonly string[],
): { older: HistoryVersion; newer: HistoryVersion } | null {
  if (selected.length !== 2) return null
  const found = selected
    .map((commit) => versions.findIndex((v) => v.commit === commit))
    .filter((index) => index >= 0)
    .sort((a, b) => b - a)
  if (found.length !== 2) return null
  return { older: versions[found[0]], newer: versions[found[1]] }
}

/**
 * The PUT body that adds `changeId` to an Environment's Tracking_Selection
 * and turns tracking on (R12.4). An id the selection already covers is not
 * added again.
 */
export function trackComponentUpdate(
  status: Pick<TrackingStatus, 'intervalMinutes' | 'selection'>,
  changeId: string,
): { enabled: true; intervalMinutes: number; selection: TrackingSelection } {
  const { selection } = status
  return {
    enabled: true,
    intervalMinutes: status.intervalMinutes,
    selection: isTracked(selection, changeId)
      ? selection
      : { ...selection, components: [...selection.components, changeId] },
  }
}
