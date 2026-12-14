/**
 * Shared helpers for the org history tracking routes (R8.1, R9.8, R10.10,
 * R10.11, R12.1, R12.2): the Environment lookup, query parsing, and the
 * mapping from Org_Tracker errors to HTTP statuses.
 *
 * | Failure                                           | Status |
 * |---------------------------------------------------|--------|
 * | missing or invalid `changeId` / `commit`          | 400 `invalid_query` |
 * | `invalid_tracking_selection` (with `invalid`)     | 400    |
 * | `tracking_interval_range`                         | 400    |
 * | Environment not found, `environment_unknown`      | 404 `environment_not_found` |
 * | Environment removed (changes only)                | 409 `environment_removed` |
 * | `tracking_off`                                    | 409    |
 * | `sync_in_progress` (with the running `sync`)      | 409    |
 * | `gateway_unsupported`                             | 409    |
 *
 * Sync error messages can carry CLI output, so they go through `redactText`.
 */

import type { NextResponse } from 'next/server'

import type { SyncRecord, TrackerError, TrackerErrorCode, TrackingStatus } from '../org-history/tracker'
import { parseChangeId } from '../salesforce/args'
import { redactText } from '../salesforce/redact'
import { getStorage } from '../storage'
import type { Environment } from '../storage/types'
import { jsonError, withApiErrors, type ApiErrorBody } from './errors'

export const ENVIRONMENT_NOT_FOUND_MESSAGE = 'The environment does not exist.'
export const ENVIRONMENT_REMOVED_MESSAGE = 'The environment has been removed.'

/** A History_Branch commit: an abbreviated or full hex object name. */
const COMMIT_PATTERN = /^[0-9a-f]{7,40}$/i

export function trackerErrorStatus(code: TrackerErrorCode): 400 | 404 | 409 {
  switch (code) {
    case 'invalid_tracking_selection':
    case 'tracking_interval_range':
      return 400
    case 'environment_unknown':
      return 404
    case 'tracking_off':
    case 'sync_in_progress':
    case 'gateway_unsupported':
      return 409
  }
}

export function redactSync(sync: SyncRecord): SyncRecord {
  return sync.errorMessage === null ? sync : { ...sync, errorMessage: redactText(sync.errorMessage) }
}

export function redactStatus(status: TrackingStatus): TrackingStatus {
  return {
    ...status,
    running: status.running ? redactSync(status.running) : null,
    recentSyncs: status.recentSyncs.map(redactSync),
  }
}

export function trackerErrorResponse(error: TrackerError): NextResponse<ApiErrorBody> {
  if (error.code === 'environment_unknown') {
    return jsonError(404, 'environment_not_found', ENVIRONMENT_NOT_FOUND_MESSAGE)
  }
  const extra: Record<string, unknown> = {}
  if (error.invalid !== undefined) extra.invalid = error.invalid
  if (error.code === 'sync_in_progress') extra.sync = error.sync ? redactSync(error.sync) : null
  return jsonError(trackerErrorStatus(error.code), error.code, error.message, extra)
}

/**
 * Runs `fn` for an Environment that exists. With `active`, a removed
 * Environment is rejected with 409, for actions that would start tracking work.
 */
export function withTrackedEnvironment(
  id: string,
  options: { active: boolean },
  fn: (env: Environment) => Promise<Response>,
): Promise<Response> {
  return withApiErrors(async () => {
    const env = await getStorage().environments.get(id)
    if (!env) return jsonError(404, 'environment_not_found', ENVIRONMENT_NOT_FOUND_MESSAGE)
    if (options.active && env.removedAt !== null) {
      return jsonError(409, 'environment_removed', ENVIRONMENT_REMOVED_MESSAGE)
    }
    return fn(env)
  })
}

type QueryResult = { ok: true; value: string } | { ok: false; response: NextResponse<ApiErrorBody> }

/** The `changeId` query parameter, which must be a `Type:FullName` id. */
export function changeIdQuery(request: Request): QueryResult {
  const value = new URL(request.url).searchParams.get('changeId')
  if (!value || !parseChangeId(value)) {
    return { ok: false, response: jsonError(400, 'invalid_query', 'The changeId query parameter must look like Type:FullName.') }
  }
  return { ok: true, value }
}

/** The `commit` query parameter, which must be a hex commit name. */
export function commitQuery(request: Request): QueryResult {
  const value = new URL(request.url).searchParams.get('commit')
  if (!value || !COMMIT_PATTERN.test(value)) {
    return { ok: false, response: jsonError(400, 'invalid_query', 'The commit query parameter must be a commit hash.') }
  }
  return { ok: true, value }
}
