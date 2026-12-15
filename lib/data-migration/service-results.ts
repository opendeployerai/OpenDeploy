/**
 * Result helpers shared by the DataMigrationService operation groups
 * (`service.ts`, `service-runs.ts`). Kept in their own module so the groups
 * can use them without importing each other.
 */

import { UnknownOrgError } from '../salesforce/args'
import type { CliError } from '../salesforce/cli-runner'
import { OrgGatewayError } from '../salesforce/gateway'
import { redactText } from '../salesforce/redact'
import type { DataMigrationError, DataMigrationErrorCode, DataResult } from './types'

export function ok<T>(value: T): DataResult<T> {
  return { ok: true, value }
}

export function fail<T = never>(
  code: DataMigrationErrorCode,
  message: string,
  extra: Omit<DataMigrationError, 'code' | 'message'> = {},
): DataResult<T> {
  return { ok: false, error: { ...extra, code, message: redactText(message) } }
}

const ORG_NOT_AUTHORIZED =
  'The org is not authorized in the Salesforce CLI. Authorize it again with `sf org login web`.'

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'Error'
}

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message ? error.message : String(error)
}

/**
 * Maps a thrown gateway error. `object` names the object of the call, so a
 * describe of an object missing from one org becomes `unknown_object`.
 * Sample and argument errors are matched by name, so this module does not
 * load the sample gateway or the CLI gateway.
 */
export function gatewayFailure<T = never>(error: unknown, object?: string): DataResult<T> {
  if (error instanceof UnknownOrgError) return fail('environment_unavailable', ORG_NOT_AUTHORIZED)
  if (error instanceof OrgGatewayError) {
    return fail('cli_error', error.error.message || 'The Salesforce CLI command failed.', {
      cliError: { ...error.error, message: redactText(error.error.message) },
    })
  }
  const name = errorName(error)
  const code = (error as { code?: unknown } | null)?.code
  const argument = (error as { argument?: unknown } | null)?.argument
  const unknownObject =
    (name === 'SampleDataError' && code === 'unknown_object') ||
    (name === 'InvalidGatewayArgumentError' && argument === 'sobject')
  if (unknownObject) {
    const what = object ?? 'The object'
    return fail('unknown_object', `${what} does not exist in the org: ${errorMessage(error)}`, object ? { object } : {})
  }
  const message = redactText(errorMessage(error))
  const cliError: CliError = { kind: 'command_failed', name: redactText(name), message }
  return fail('cli_error', message, { cliError, ...(object ? { object } : {}) })
}
