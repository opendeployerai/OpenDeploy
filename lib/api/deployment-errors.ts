/**
 * Maps deployment service failures to HTTP responses, in one place for every
 * deployment route (design, "Error Handling").
 *
 * | ServiceFailure reason                                   | Status          |
 * |---------------------------------------------------------|-----------------|
 * | `invalid_name`, `same_environment`, `environment_not_saved`, `no_changes`, `unknown_changes`, `deleted_changes` | 400 |
 * | `not_found`                                             | 404             |
 * | `wrong_status`, `environment_removed`, `no_job`         | 409             |
 * | `environment_unavailable`, `checks_failed`, `target_busy` | 409           |
 * | `project_unavailable`, `missing_changes` (with `ids`)   | 409             |
 * | `source_not_supported`                                  | 400             |
 * | `gate_failed`                                           | 409, or 400 when the only reason is a typed label mismatch (Req 11.5) |
 * | `cli_error`, `listing_failed`, `job_start_failed`       | 502 / 503 / 504 by CLI error kind |
 * | `retrieve_failed`                                       | 502             |
 *
 * Every body is `{ error, code, ...details }`, where `code` is the failure
 * reason. Run-gate reasons come back as `{ code, message }` pairs, with the
 * running deployment's name and the login commands when they apply.
 */

import type { NextResponse } from 'next/server'

import {
  describeGateReason,
  type LoginCommands,
  type ServiceFailure,
} from '../deployments/service'
import type { RunGateReason } from '../deployments/run-gate'
import { toDeploymentResource } from '../deployments/view'
import { redactText } from '../salesforce/redact'
import { getStorage } from '../storage'
import { cliErrorResponse, cliErrorStatus, jsonError, type ApiErrorBody } from './errors'

/** Labels used to word run-gate reasons. */
export type FailureContext = { sourceLabel: string; targetLabel: string }

export type GateReasonView = { code: RunGateReason; message: string }

const FALLBACK_CONTEXT: FailureContext = { sourceLabel: 'source', targetLabel: 'target' }

export function serviceFailureStatus(failure: ServiceFailure): number {
  switch (failure.reason) {
    case 'invalid_name':
    case 'same_environment':
    case 'environment_not_saved':
    case 'source_not_supported':
    case 'no_changes':
    case 'unknown_changes':
    case 'deleted_changes':
      return 400
    case 'not_found':
      return 404
    case 'wrong_status':
    case 'environment_removed':
    case 'no_job':
    case 'environment_unavailable':
    case 'checks_failed':
    case 'target_busy':
    case 'project_unavailable':
    case 'missing_changes':
      return 409
    case 'gate_failed':
      return failure.reasons.every((reason) => reason === 'confirmation_mismatch') ? 400 : 409
    case 'cli_error':
    case 'job_start_failed':
      return cliErrorStatus(failure.error.kind)
    case 'listing_failed':
      return failure.error ? cliErrorStatus(failure.error.kind) : 502
    case 'retrieve_failed':
      return 502
  }
}

function gateReasons(
  reasons: RunGateReason[],
  context: FailureContext,
  runningName: string | null,
  loginCommands: LoginCommands,
): GateReasonView[] {
  return reasons.map((code) => ({
    code,
    message: describeGateReason(code, { ...context, runningName, loginCommands }),
  }))
}

/** The response for a service failure. `context` supplies the labels for run-gate reason messages. */
export function serviceFailureResponse(
  failure: ServiceFailure,
  context: FailureContext | null = null,
): NextResponse<ApiErrorBody> {
  const status = serviceFailureStatus(failure)
  const message = redactText(failure.message)
  const labels = context ?? FALLBACK_CONTEXT
  switch (failure.reason) {
    case 'cli_error':
      return cliErrorResponse(failure.error)
    case 'listing_failed':
      // The saved selection is unchanged (Req 7.11).
      return failure.error
        ? cliErrorResponse(failure.error)
        : jsonError(status, failure.reason, message)
    case 'wrong_status':
      return jsonError(status, failure.reason, message, { status: failure.status })
    case 'environment_not_saved':
    case 'environment_removed':
      return jsonError(status, failure.reason, message, { side: failure.side })
    case 'unknown_changes':
    case 'deleted_changes':
    case 'missing_changes':
      return jsonError(status, failure.reason, message, { ids: failure.ids })
    case 'project_unavailable':
      return jsonError(status, failure.reason, message, { cause: failure.cause })
    case 'environment_unavailable':
      return jsonError(status, failure.reason, message, {
        reasons: gateReasons(failure.reasons, labels, null, failure.loginCommands),
        loginCommands: failure.loginCommands,
      })
    case 'checks_failed':
      return jsonError(status, failure.reason, message, { checks: failure.checks })
    case 'gate_failed':
      return jsonError(status, failure.reason, message, {
        reasons: gateReasons(failure.reasons, labels, failure.runningDeployment?.name ?? null, failure.loginCommands),
        runningDeployment: failure.runningDeployment,
        loginCommands: failure.loginCommands,
      })
    case 'target_busy':
      return jsonError(status, failure.reason, message, { runningDeployment: failure.runningDeployment })
    case 'retrieve_failed':
      return jsonError(status, failure.reason, message, { deployment: toDeploymentResource(failure.deployment) })
    case 'job_start_failed':
      return jsonError(status, failure.reason, message, {
        deployment: toDeploymentResource(failure.deployment),
        cliErrorName: redactText(failure.error.name),
      })
    case 'invalid_name':
    case 'same_environment':
    case 'no_changes':
    case 'not_found':
    case 'no_job':
    case 'source_not_supported':
      return jsonError(status, failure.reason, message)
  }
}

/** Like `serviceFailureResponse`, loading the deployment's labels when the failure lists run-gate reasons. */
export async function deploymentFailureResponse(
  deploymentId: string,
  failure: ServiceFailure,
): Promise<NextResponse<ApiErrorBody>> {
  let context: FailureContext | null = null
  if (failure.reason === 'gate_failed' || failure.reason === 'environment_unavailable') {
    const deployment = await getStorage().deployments.get(deploymentId)
    if (deployment) context = { sourceLabel: deployment.sourceLabel, targetLabel: deployment.targetLabel }
  }
  return serviceFailureResponse(failure, context)
}
