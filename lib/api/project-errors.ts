/**
 * Maps Local_Project service failures to HTTP responses (design, "Error Handling", Part 1).
 *
 * | Failure                                                                  | Status |
 * |--------------------------------------------------------------------------|--------|
 * | `invalid_label`, `invalid_path`, `inside_staging`, `not_a_project`,      | 400    |
 * |   `invalid_json`, `no_package_directories`, `invalid_folder_name`        |        |
 * | `invalid_selection`, `unknown_changes`, `deleted_changes`                | 400    |
 * | `ProjectPathError` (a path escapes the Project_Root)                     | 400    |
 * | `root_taken`, `root_inside_project`, `folder_not_empty`                  | 409    |
 * | `project_unavailable`, `environment_removed`, `environment_unavailable`, | 409    |
 * |   `retrieve_running`, Local_Changes `unavailable`                        |        |
 * | `project_not_found`, `environment_not_found`, `not_found`                | 404    |
 * | `cli_error`                                                              | 502 / 503 / 504 by CLI error kind |
 * | `unsupported`                                                            | 501    |
 * | Git failure while reading the Working_Tree_Status                        | 409 (`not_installed`, `not_a_repo`), 504 (`timeout`), else 502 |
 */

import type { NextResponse } from 'next/server'

import type { RepoErrorKind } from '../git/repo'
import type { LocalChangesResult } from '../projects/local-changes'
import type { RegisterFailure, CreateProjectResult } from '../projects/registry'
import type { RetrieveRefusal } from '../projects/retrieve'
import { redactText } from '../salesforce/redact'
import { cliErrorResponse, jsonError, type ApiErrorBody } from './errors'

export const PROJECT_UNAVAILABLE_MESSAGE = 'The project is unavailable.'

type CreateFailure = Exclude<CreateProjectResult, { ok: true }>

/** The response for a refused create or register. */
export function projectRegistryFailureResponse(failure: RegisterFailure | CreateFailure): NextResponse<ApiErrorBody> {
  switch (failure.reason) {
    case 'cli_error':
      return cliErrorResponse(failure.error)
    case 'invalid_label':
      return jsonError(400, failure.reason, failure.message, { rule: failure.rule })
    case 'root_taken':
    case 'root_inside_project':
    case 'folder_not_empty':
      return jsonError(409, failure.reason, failure.message)
    case 'invalid_path':
    case 'inside_staging':
    case 'not_a_project':
    case 'invalid_json':
    case 'no_package_directories':
    case 'invalid_folder_name':
      return jsonError(400, failure.reason, failure.message)
  }
}

export function retrieveRefusalStatus(refusal: RetrieveRefusal): number {
  switch (refusal.reason) {
    case 'project_not_found':
    case 'environment_not_found':
      return 404
    case 'invalid_selection':
    case 'unknown_changes':
    case 'deleted_changes':
      return 400
    case 'project_unavailable':
    case 'environment_removed':
    case 'environment_unavailable':
    case 'retrieve_running':
      return 409
    case 'unsupported':
      return 501
    case 'cli_error':
      return refusal.error ? cliErrorResponse(refusal.error).status : 502
  }
}

/** The response for a retrieve (or Change listing) refused before it started. */
export function retrieveRefusalResponse(refusal: RetrieveRefusal): NextResponse<ApiErrorBody> {
  const message = redactText(refusal.message)
  switch (refusal.reason) {
    case 'cli_error':
      return refusal.error ? cliErrorResponse(refusal.error) : jsonError(502, refusal.reason, message)
    case 'project_unavailable':
      return jsonError(409, refusal.reason, message, { cause: refusal.availability })
    case 'environment_unavailable':
      return jsonError(409, refusal.reason, message, { loginCommand: refusal.loginCommand })
    case 'unknown_changes':
    case 'deleted_changes':
      return jsonError(400, refusal.reason, message, { ids: refusal.ids })
    default:
      return jsonError(retrieveRefusalStatus(refusal), refusal.reason, message)
  }
}

function gitKindStatus(kind: RepoErrorKind): number {
  switch (kind) {
    case 'not_installed':
    case 'not_a_repo':
      return 409
    case 'timeout':
      return 504
    default:
      return 502
  }
}

/**
 * The response for a Local_Changes result that is not `ok` or `no_baseline`.
 * Returns null for those two, which the route returns as a 200 body.
 */
export function localChangesFailureResponse(result: LocalChangesResult): NextResponse<ApiErrorBody> | null {
  switch (result.status) {
    case 'ok':
    case 'no_baseline':
      return null
    case 'not_found':
      return jsonError(404, 'not_found', result.message)
    case 'unavailable':
      return jsonError(409, 'project_unavailable', PROJECT_UNAVAILABLE_MESSAGE, { cause: result.reason, detail: result.message })
    case 'git_error':
      return jsonError(gitKindStatus(result.kind), 'git_error', redactText(result.message), { kind: result.kind })
  }
}
