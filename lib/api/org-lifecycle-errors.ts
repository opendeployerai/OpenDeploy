/**
 * Shared helpers for the org lifecycle routes (`app/api/orgs/**`): the mapping
 * from OrgLifecycleService, LoginManager, and DefinitionError codes to HTTP
 * statuses (design "Error Handling"), and the JSON shape of those errors.
 *
 * | Code                                                        | Status |
 * |-------------------------------------------------------------|--------|
 * | `invalid_alias`, `invalid_url`, `invalid_login_type`,       | 400    |
 * | `invalid_duration`, `invalid_definition`, `invalid_label`,  |        |
 * | `invalid_class_name`, `invalid_sandbox_name`,               |        |
 * | `invalid_license_type`, `invalid_description`               |        |
 * | `not_dev_hub`, `not_scratch_org`, `not_test_org`,           | 400    |
 * | `not_production_org`                                        |        |
 * | `confirmation_mismatch`, `confirmation_required`            | 400    |
 * | `unknown_org`, `unknown_project`                            | 404    |
 * | `login_in_progress`, `devhub_missing`, `devhub_unavailable`,| 409    |
 * | `quota_exhausted`, `org_busy`, `project_busy`,              |        |
 * | `org_unavailable`, `sandbox_not_authorized`                 |        |
 * | `cli_error`                                                 | 502 (`not_installed` 503, `timeout` 504) |
 *
 * Messages from the service and the LoginManager are already redacted; they go
 * through `redactText` once more before leaving the server. A CLI failure's
 * `payload` is never sent; only its kind is.
 */

import type { NextResponse } from 'next/server'

import type { DefinitionError } from '../orgs/definition'
import type { LoginError, LoginErrorCode } from '../orgs/login'
import type { DevHubView, OrgLifecycleError, OrgLifecycleErrorCode, Section } from '../orgs/service'
import type { CliErrorKind } from '../salesforce/cli-runner'
import { redactText } from '../salesforce/redact'
import { cliErrorStatus, jsonError, type ApiErrorBody } from './errors'

export type OrgLifecycleApiErrorCode = OrgLifecycleErrorCode | LoginErrorCode

export type OrgLifecycleStatus = 400 | 404 | 409 | 502 | 503 | 504

/** The HTTP status of each org lifecycle error code. `cliKind` refines `cli_error`. */
export function orgLifecycleErrorStatus(code: OrgLifecycleApiErrorCode, cliKind?: CliErrorKind): OrgLifecycleStatus {
  switch (code) {
    case 'invalid_alias':
    case 'invalid_url':
    case 'invalid_login_type':
    case 'invalid_duration':
    case 'invalid_definition':
    case 'invalid_label':
    case 'invalid_class_name':
    case 'invalid_sandbox_name':
    case 'invalid_license_type':
    case 'invalid_description':
    case 'not_dev_hub':
    case 'not_scratch_org':
    case 'not_test_org':
    case 'not_production_org':
    case 'confirmation_mismatch':
    case 'confirmation_required':
      return 400
    case 'unknown_org':
    case 'unknown_project':
      return 404
    case 'login_in_progress':
    case 'devhub_missing':
    case 'devhub_unavailable':
    case 'quota_exhausted':
    case 'org_busy':
    case 'project_busy':
    case 'org_unavailable':
    case 'sandbox_not_authorized':
      return 409
    case 'cli_error':
      return cliKind ? cliErrorStatus(cliKind) : 502
  }
}

/** The JSON form of a service error: code, message, and its safe details. */
export type OrgLifecycleErrorJson = Omit<OrgLifecycleError, 'cliError' | 'message'> & {
  error: string
  cliErrorKind?: CliErrorKind
}

/** A service error as plain JSON (for error responses and for failed sections of a view). */
export function orgLifecycleErrorJson(error: OrgLifecycleError): OrgLifecycleErrorJson {
  const { cliError, message, ...details } = error
  const body: OrgLifecycleErrorJson = { ...details, error: redactText(message) }
  if (cliError) body.cliErrorKind = cliError.kind
  return body
}

/** A failed OrgLifecycleService result as a response. */
export function orgLifecycleErrorResponse(error: OrgLifecycleError): NextResponse<ApiErrorBody> {
  const { error: message, code, ...extra } = orgLifecycleErrorJson(error)
  return jsonError(orgLifecycleErrorStatus(code, error.cliError?.kind), code, message, extra)
}

/** A refused `LoginManager.start` as a response (R1.5, R1.6, R1.10, R1.14). */
export function loginErrorResponse(error: LoginError): NextResponse<ApiErrorBody> {
  const extra: Record<string, unknown> = {}
  if (error.rule !== undefined) extra.rule = error.rule
  if (error.waitingAlias !== undefined) extra.waitingAlias = error.waitingAlias
  return jsonError(orgLifecycleErrorStatus(error.code), error.code, redactText(error.message), extra)
}

/** A rejected scratch org definition as a 400 `invalid_definition` response, with the problem as `rule`. */
export function definitionErrorResponse(error: DefinitionError): NextResponse<ApiErrorBody> {
  return jsonError(orgLifecycleErrorStatus(error.code), error.code, redactText(error.message), { rule: error.problem })
}

function sectionJson<T>(section: Section<T> | null): { ok: true; value: T } | { ok: false; error: OrgLifecycleErrorJson } | null {
  if (section === null || section.ok) return section
  return { ok: false, error: orgLifecycleErrorJson(section.error) }
}

/** A DevHubView for the browser: failed sections carry the JSON error form, without CLI payloads. */
export function devHubViewJson(view: DevHubView) {
  return { ...view, quota: sectionJson(view.quota), scratchOrgs: sectionJson(view.scratchOrgs) }
}
