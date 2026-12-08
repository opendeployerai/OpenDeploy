/**
 * Shared HTTP helpers for the API routes: JSON error responses, body parsing
 * at the trust boundary, and the mapping from domain errors to status codes
 * (design, "Error Handling").
 *
 * | Error                                   | Status |
 * |-----------------------------------------|--------|
 * | CLI `not_installed`                     | 503    |
 * | CLI `timeout`                           | 504    |
 * | CLI `command_failed` / `bad_output`     | 502    |
 * | Org not authorized in the CLI           | 409    |
 * | Registry `invalid_label`/`invalid_order`/`org_not_authorized` | 400 |
 * | Registry `not_found`                    | 404    |
 * | Registry `org_already_saved`            | 409    |
 * | Change_Finder `environment_not_found`   | 404    |
 * | Change_Finder `environment_removed`     | 409    |
 *
 * Every message derived from CLI output goes through `redactText` again
 * before it leaves the server.
 */

import { NextResponse } from 'next/server'
import type { z } from 'zod'

import { ChangeFinderError } from '../changes/finder'
import type { RegistryError, RegistryErrorCode } from '../environments/registry'
import { UnknownOrgError } from '../salesforce/args'
import { OrgGatewayError, type CliError } from '../salesforce/gateway'
import { ProjectPathError } from '../projects/path'
import { redactText } from '../salesforce/redact'
import { StorageConstraintError, StorageNotFoundError } from '../storage'

/** Where the dashboard sends the Local_User when the CLI is missing (Req 4.8). */
export const SF_CLI_INSTALL_URL = 'https://developer.salesforce.com/tools/salesforcecli'

export const CLI_TIMEOUT_MESSAGE = 'The Salesforce CLI did not respond in time.'
export const CLI_NOT_INSTALLED_MESSAGE =
  'The Salesforce CLI is not installed or could not be found. Install it, or set OPENDEPLOY_SF_PATH.'

/** The JSON body of every error response. `error` is always a readable message. */
export type ApiErrorBody = { error: string; code: string } & Record<string, unknown>

export function jsonError(
  status: number,
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
): NextResponse<ApiErrorBody> {
  return NextResponse.json({ ...extra, error: message, code }, { status })
}

// --- CLI errors ------------------------------------------------------------

export function cliErrorStatus(kind: CliError['kind']): 502 | 503 | 504 {
  switch (kind) {
    case 'not_installed':
      return 503
    case 'timeout':
      return 504
    case 'command_failed':
    case 'bad_output':
      return 502
  }
}

/** A CLI failure as a response: 503 not installed, 504 timeout, 502 otherwise. */
export function cliErrorResponse(error: CliError): NextResponse<ApiErrorBody> {
  const status = cliErrorStatus(error.kind)
  switch (error.kind) {
    case 'not_installed':
      return jsonError(status, 'cli_not_installed', CLI_NOT_INSTALLED_MESSAGE, { installUrl: SF_CLI_INSTALL_URL })
    case 'timeout':
      return jsonError(status, 'cli_timeout', CLI_TIMEOUT_MESSAGE)
    default:
      return jsonError(status, error.kind === 'bad_output' ? 'cli_bad_output' : 'cli_command_failed', redactText(error.message || 'The Salesforce CLI command failed.'), {
        cliErrorName: redactText(error.name),
      })
  }
}

// --- Registry errors -------------------------------------------------------

export function registryErrorStatus(code: RegistryErrorCode): 400 | 404 | 409 {
  switch (code) {
    case 'invalid_label':
    case 'invalid_order':
    case 'org_not_authorized':
      return 400
    case 'not_found':
      return 404
    case 'org_already_saved':
      return 409
  }
}

export function registryErrorResponse(error: RegistryError): NextResponse<ApiErrorBody> {
  return jsonError(registryErrorStatus(error.code), error.code, error.message, error.rule ? { rule: error.rule } : {})
}

// --- Thrown errors ---------------------------------------------------------

/**
 * Maps a known thrown error to a response, or returns null for anything else.
 * Exported so other routes (deployments, task 9.5) can reuse the mapping.
 */
export function errorToResponse(error: unknown): NextResponse<ApiErrorBody> | null {
  if (error instanceof OrgGatewayError) return cliErrorResponse(error.error)
  if (error instanceof UnknownOrgError) {
    return jsonError(
      409,
      'org_not_authorized',
      'The org is not authorized in the Salesforce CLI. Authorize it again with `sf org login web`.',
    )
  }
  if (error instanceof ProjectPathError) return jsonError(400, 'invalid_path', error.message)
  if (error instanceof StorageNotFoundError) return jsonError(404, 'not_found', error.message)
  if (error instanceof StorageConstraintError) return jsonError(409, error.constraint, error.message)
  if (error instanceof ChangeFinderError) {
    return error.reason === 'environment_not_found'
      ? jsonError(404, error.reason, error.message)
      : jsonError(409, error.reason, error.message)
  }
  return null
}

/** Runs a route body and turns known errors into JSON responses; unknown errors become a logged 500. */
export async function withApiErrors(handler: () => Promise<Response>): Promise<Response> {
  try {
    return await handler()
  } catch (error) {
    const mapped = errorToResponse(error)
    if (mapped) return mapped
    console.error('Unexpected API error:', error instanceof Error ? redactText(error.stack ?? error.message) : error)
    return jsonError(500, 'internal_error', 'Something went wrong on the OpenDeploy server.')
  }
}

// --- Request parsing -------------------------------------------------------

export type Parsed<T> = { ok: true; value: T } | { ok: false; response: NextResponse<ApiErrorBody> }

/** Reads a JSON body and validates it with `schema`; failures become 400 responses. */
export async function parseJsonBody<S extends z.ZodType>(request: Request, schema: S): Promise<Parsed<z.infer<S>>> {
  let body: unknown
  try {
    body = await request.json()
  } catch {
    return { ok: false, response: jsonError(400, 'invalid_body', 'The request body must be valid JSON.') }
  }
  const result = schema.safeParse(body)
  if (!result.success) {
    const issue = result.error.issues[0]
    const where = issue && issue.path.length > 0 ? `${issue.path.join('.')}: ` : ''
    return {
      ok: false,
      response: jsonError(400, 'invalid_body', `Invalid request body. ${where}${issue?.message ?? ''}`.trim()),
    }
  }
  return { ok: true, value: result.data }
}

/** Like `parseJsonBody`, but an empty body is read as `{}` (for actions whose fields are all optional). */
export async function parseOptionalJsonBody<S extends z.ZodType>(request: Request, schema: S): Promise<Parsed<z.infer<S>>> {
  let text: string
  try {
    text = await request.text()
  } catch {
    text = ''
  }
  const source = text.trim().length === 0 ? '{}' : text
  return parseJsonBody(new Request(request.url, { method: 'POST', body: source }), schema)
}

/** True when the query string asks for a refresh (`?refresh=1` or `?refresh=true`). */
export function wantsRefresh(request: Request): boolean {
  const value = new URL(request.url).searchParams.get('refresh')
  return value === '1' || value === 'true'
}
