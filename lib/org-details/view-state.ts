/**
 * What a screen shows for one Org_Detail (org-metadata-cache design, "Screen
 * state and controls"). Pure, so every listed screen decides the same way and
 * a failure with data on screen never replaces the data with an error (R7.1).
 */

export type DetailView =
  | { kind: 'loading'; retrying: boolean }
  | { kind: 'ready'; readAt: string | null; refreshing: boolean; retrying: boolean }
  | { kind: 'ready-with-warning'; readAt: string | null; message: string; refreshing: boolean; retrying: boolean }
  | { kind: 'error'; message: string; retrying: boolean }

export type DetailViewInput = {
  /** The screen has data for this Org_Detail (a Stored_Copy or an earlier response). */
  hasData: boolean
  /** ISO 8601 Read_Time of the data, when known. */
  readAt: string | null
  /** A Refresh started by the Local_User is running (R3.7). */
  refreshing: boolean
  /** The request error or the route's `detail.refreshError` message. */
  error: string | null
  /** The failed request is being retried in the background (R7.2). */
  retrying: boolean
}

/**
 * Data plus an error gives `ready-with-warning` (R7.1, R3.8); no data plus an
 * error gives `error`, which the screen shows with a Retry control (R7.3);
 * data with no error gives `ready`, so a retry that succeeds removes the
 * notice (R7.5). `retrying` is carried through unchanged (R7.2).
 */
export function detailViewState(input: DetailViewInput): DetailView {
  const { hasData, readAt, refreshing, error, retrying } = input
  if (!hasData) return error === null ? { kind: 'loading', retrying } : { kind: 'error', message: error, retrying }
  if (error === null) return { kind: 'ready', readAt, refreshing, retrying }
  return { kind: 'ready-with-warning', readAt, message: error, refreshing, retrying }
}

const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

function plural(count: number, unit: string): string {
  return `${count} ${unit}${count === 1 ? '' : 's'}`
}

/**
 * A Read_Time as relative text, such as "Read 3 minutes ago" (R3.9). Times
 * under a minute old, and times slightly in the future from clock skew, read
 * "Read just now". Units round down: 59 minutes is "59 minutes", 60 is "1 hour".
 */
export function formatReadTime(readAt: string, now: number | Date): string {
  const readMs = Date.parse(readAt)
  const nowMs = typeof now === 'number' ? now : now.getTime()
  if (Number.isNaN(readMs) || Number.isNaN(nowMs)) return 'Read time unknown'
  const age = nowMs - readMs
  if (age < MINUTE) return 'Read just now'
  if (age < HOUR) return `Read ${plural(Math.floor(age / MINUTE), 'minute')} ago`
  if (age < DAY) return `Read ${plural(Math.floor(age / HOUR), 'hour')} ago`
  return `Read ${plural(Math.floor(age / DAY), 'day')} ago`
}

/** The exact Read_Time shown on hover or focus (R3.9), in the browser's locale. */
export function exactReadTime(readAt: string): string {
  const date = new Date(readAt)
  return Number.isNaN(date.getTime()) ? readAt : date.toLocaleString()
}

/** `url` with `refresh=1` added, the query parameter routes read as a Refresh (R3.6). */
export function withRefreshParam(url: string): string {
  const hashAt = url.indexOf('#')
  const base = hashAt === -1 ? url : url.slice(0, hashAt)
  const hash = hashAt === -1 ? '' : url.slice(hashAt)
  const separator = base.includes('?') ? (base.endsWith('?') || base.endsWith('&') ? '' : '&') : '?'
  return `${base}${separator}refresh=1${hash}`
}
