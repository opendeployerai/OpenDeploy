/**
 * Browser-safe helpers for the environment settings screen (task 11.1).
 * Pure functions only, so they can be tested without a DOM.
 */

import type { OrgType } from '../storage/types'

/** Same range the server enforces for the Recent_Changes_Window (Req 7.6). */
export const WINDOW_MIN_DAYS = 1
export const WINDOW_MAX_DAYS = 365

export type WindowInput = { ok: true; days: number } | { ok: false; message: string }

/** Checks the text typed into the window field before it is sent (Req 7.6). */
export function parseWindowInput(text: string): WindowInput {
  const trimmed = text.trim()
  const rule = `Enter a whole number of days from ${WINDOW_MIN_DAYS} to ${WINDOW_MAX_DAYS}.`
  if (!/^\d+$/.test(trimmed)) return { ok: false, message: rule }
  const days = Number(trimmed)
  if (!Number.isSafeInteger(days) || days < WINDOW_MIN_DAYS || days > WINDOW_MAX_DAYS) {
    return { ok: false, message: rule }
  }
  return { ok: true, days }
}

/**
 * Returns a copy of `items` with the item at `index` moved one step up
 * (`-1`) or down (`1`). Out-of-range moves return the list unchanged.
 */
export function moveItem<T>(items: readonly T[], index: number, direction: -1 | 1): T[] {
  const next = [...items]
  const target = index + direction
  if (index < 0 || index >= next.length || target < 0 || target >= next.length) return next
  ;[next[index], next[target]] = [next[target], next[index]]
  return next
}

export const ORG_TYPE_LABELS: Record<OrgType, string> = {
  production: 'Production',
  sandbox: 'Sandbox',
  scratch: 'Scratch org',
}

/** An error returned by an OpenDeployer API route, with the fields the screen uses. */
export class ApiRequestError extends Error {
  readonly status: number
  readonly code: string | null
  readonly installUrl: string | null

  constructor(message: string, status: number, code: string | null, installUrl: string | null) {
    super(message)
    this.name = 'ApiRequestError'
    this.status = status
    this.code = code
    this.installUrl = installUrl
  }
}

/** Builds an `ApiRequestError` from an error body (`{ error, code, installUrl? }`). */
export function toApiError(status: number, body: unknown, fallback: string): ApiRequestError {
  const record = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {}
  const message = typeof record.error === 'string' && record.error.trim() !== '' ? record.error : fallback
  const code = typeof record.code === 'string' ? record.code : null
  const installUrl = typeof record.installUrl === 'string' && /^https:\/\//.test(record.installUrl) ? record.installUrl : null
  return new ApiRequestError(message, status, code, installUrl)
}

/** Sends a request and returns its JSON, or throws an `ApiRequestError`. */
export async function requestJson<T>(url: string, init: RequestInit = {}, fallback = 'Request failed.'): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: init.body !== undefined ? { 'Content-Type': 'application/json', ...init.headers } : init.headers,
  })
  const body: unknown = await response.json().catch(() => null)
  if (!response.ok) throw toApiError(response.status, body, fallback)
  return body as T
}

/** A heading for a CLI error code, so the screen can say what kind of failure it was. */
export function cliErrorTitle(code: string | null): string | null {
  switch (code) {
    case 'cli_not_installed':
      return 'Salesforce CLI not found'
    case 'cli_timeout':
      return 'Salesforce CLI timed out'
    case 'cli_command_failed':
    case 'cli_bad_output':
      return 'Salesforce CLI command failed'
    default:
      return null
  }
}
