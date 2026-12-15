/**
 * Shared helpers for the Data_Migrator routes (`app/api/data/**`): the mapping
 * from DataMigrationError codes to HTTP statuses (design "Error Handling"), and
 * the JSON shape of those errors.
 *
 * | Code                                                          | Status |
 * |---------------------------------------------------------------|--------|
 * | `invalid_plan`, `invalid_plan_name`, `same_environment`,      | 400    |
 * | `invalid_filter`, `invalid_operation`, `invalid_lookup_rule`, |        |
 * | `invalid_masking_rule`, `unknown_field`, `unknown_object`,    |        |
 * | `plan_cycle`, `confirmation_mismatch`                         |        |
 * | `production_migration_ui_only`                                | 403    |
 * | `not_found`                                                   | 404    |
 * | `environment_unavailable`, `target_busy`, `plan_locked`,      | 409    |
 * | `nothing_to_retry`, `nothing_to_copy`                         |        |
 * | `rollback_expired`, `comparison_stale`                        | 410    |
 * | `cli_error`                                                   | 502 (`not_installed` 503, `timeout` 504) |
 *
 * Messages go through `redactText` once more before leaving the server. A CLI
 * failure's payload is never sent; only its kind is.
 */

import { NextResponse } from 'next/server'

import type { DataMigrationError, DataMigrationErrorCode, DataResult } from '../data-migration/types'
import type { CliErrorKind } from '../salesforce/cli-runner'
import { redactText } from '../salesforce/redact'
import { cliErrorStatus, jsonError, type ApiErrorBody } from './errors'

export type DataMigrationStatus = 400 | 403 | 404 | 409 | 410 | 502 | 503 | 504

/** The HTTP status of each Data_Migrator error code. `cliKind` refines `cli_error`. */
export function dataMigrationErrorStatus(code: DataMigrationErrorCode, cliKind?: CliErrorKind): DataMigrationStatus {
  switch (code) {
    case 'invalid_plan':
    case 'invalid_plan_name':
    case 'same_environment':
    case 'invalid_filter':
    case 'invalid_operation':
    case 'invalid_lookup_rule':
    case 'invalid_masking_rule':
    case 'unknown_field':
    case 'unknown_object':
    case 'plan_cycle':
    case 'confirmation_mismatch':
      return 400
    case 'production_migration_ui_only':
      return 403
    case 'not_found':
      return 404
    case 'environment_unavailable':
    case 'target_busy':
    case 'plan_locked':
    case 'nothing_to_retry':
    case 'nothing_to_copy':
      return 409
    case 'rollback_expired':
    case 'comparison_stale':
      return 410
    case 'cli_error':
      return cliKind ? cliErrorStatus(cliKind) : 502
  }
}

/** The JSON form of a service error: code, redacted message, and its safe details. */
export type DataMigrationErrorJson = Omit<DataMigrationError, 'cliError' | 'message'> & {
  error: string
  cliErrorKind?: CliErrorKind
}

export function dataMigrationErrorJson(error: DataMigrationError): DataMigrationErrorJson {
  const { cliError, message, ...details } = error
  const body: DataMigrationErrorJson = { ...details, error: redactText(message) }
  if (cliError) body.cliErrorKind = cliError.kind
  return body
}

/** A failed DataMigrationService result as a response. */
export function dataMigrationErrorResponse(error: DataMigrationError): NextResponse<ApiErrorBody> {
  const { error: message, code, ...extra } = dataMigrationErrorJson(error)
  return jsonError(dataMigrationErrorStatus(code, error.cliError?.kind), code, message, extra)
}

/** A `DataResult` as a response: the value as JSON with `status` on success, the mapped error otherwise. */
export function dataResultResponse<T>(result: DataResult<T>, status = 200): NextResponse {
  if (!result.ok) return dataMigrationErrorResponse(result.error)
  return NextResponse.json(result.value, { status })
}
