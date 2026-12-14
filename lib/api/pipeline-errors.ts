/**
 * Maps story, pipeline, and promotion failures to HTTP responses (design, "Error Handling", Part 2b rows).
 * Every service failure is `{ ok: false, reason, message, ... }`; the reason picks the status.
 *
 * | Failure                                                                                  | Status |
 * |------------------------------------------------------------------------------------------|--------|
 * | `invalid_title`, `too_few_stages`, `duplicate_environment`, `duplicate_branch`,          | 400    |
 * |   `reserved_prefix`, `invalid_branch`, `environment_unknown`, `last_stage_not_main`,     |        |
 * |   `pipeline_invalid` (with `issues`),                                                    |        |
 * |   `reorder_invalid`, `invalid_stage`, `empty_message`, `nothing_selected`,               |        |
 * |   `deleted_selected`, `no_stories`, `story_empty`, `story_not_in_source`,                |        |
 * |   `story_already_present`, `story_not_missing`, `confirmation_mismatch`                  |        |
 * | `project_unknown`, `story_unknown`, `promotion_unknown`, `run_not_found`, `not_found`,   | 404    |
 * |   `stage_unknown`                                                                        |        |
 * | `vc_off`, `no_pipeline`, `main_missing_commit`, `branch_exists`, `dirty_conflict`,       | 409    |
 * |   `identity_required`, `project_unavailable`, `project_busy`, `stage_not_runnable`,      |        |
 * |   `promotion_active`, `promotion_in_progress`, `dirty_tree`, `feature_branch_missing`, `wrong_state`,             |        |
 * |   `start_blocked`, `retrieve_failed`, `branch_missing`, `branch_not_checked_out`,        |        |
 * |   `no_components`, `merge_conflict`, `branches_diverged`, `blocked_merge`                |        |
 * | `git_error`, `git_failed`                                                                | by Git error kind (see git-errors.ts) |
 * | `run_failed`, `validation_not_started`                                                   | 502    |
 */

import { NextResponse } from 'next/server'

import type { RepoError } from '../git/repo'
import { jsonError, type ApiErrorBody } from './errors'
import { projectBusyResponse, repoErrorResponse, NOT_FOUND_MESSAGE, VERSION_CONTROL_OFF_MESSAGE } from './git-errors'
import { PROJECT_UNAVAILABLE_MESSAGE } from './project-errors'
import { redactGitText } from '../git/redact'
import type { ProjectBusy } from '../projects/lock'
import type { ConfirmResult, PromotionStepResult, RetryResult, StartPromotionResult } from '../pipeline/promotion-runner'

/** A typed service failure. Extra fields (files, ids, missing, ...) are copied into the body. */
export type ServiceFailure = { ok: false; reason: string }

const BAD_REQUEST = new Set([
  'invalid_title',
  'too_few_stages',
  'duplicate_environment',
  'duplicate_branch',
  'reserved_prefix',
  'invalid_branch',
  'environment_unknown',
  'last_stage_not_main',
  'pipeline_invalid',
  'reorder_invalid',
  'invalid_stage',
  'empty_message',
  'nothing_selected',
  'deleted_selected',
  'no_stories',
  'story_empty',
  'story_not_in_source',
  'story_already_present',
  'story_not_missing',
  'confirmation_mismatch',
])

const NOT_FOUND = new Set(['project_unknown', 'story_unknown', 'promotion_unknown', 'run_not_found', 'not_found', 'stage_unknown'])

const CONFLICT = new Set([
  'no_pipeline',
  'main_missing_commit',
  'branch_exists',
  'dirty_conflict',
  'stage_not_runnable',
  'promotion_active',
  'promotion_in_progress',
  'dirty_tree',
  'feature_branch_missing',
  'wrong_state',
  'start_blocked',
  'retrieve_failed',
  'branch_missing',
  'branch_not_checked_out',
  'no_components',
  'merge_conflict',
  'branches_diverged',
  'blocked_merge',
])

/** Fields of a failure that are copied to the body; everything else (Git error objects) stays server-side. */
const EXTRA_KEYS = ['rule', 'stageIndex', 'issues', 'files', 'ids', 'missing', 'storyId', 'stageId', 'promotionId', 'state', 'retrieveReason', 'deploymentId']

function extrasOf(failure: ServiceFailure): Record<string, unknown> {
  const fields = failure as Record<string, unknown>
  const extra: Record<string, unknown> = {}
  for (const key of EXTRA_KEYS) if (fields[key] !== undefined) extra[key] = fields[key]
  return extra
}

function isGitFailure(failure: ServiceFailure): failure is ServiceFailure & { gitError: RepoError } {
  const error = (failure as Record<string, unknown>).gitError
  return typeof error === 'object' && error !== null && 'kind' in error
}

/** The response for any failed story, pipeline, promotion, or run service result. */
export function pipelineFailureResponse(failure: ServiceFailure): NextResponse<ApiErrorBody> {
  const { reason } = failure
  const raw = (failure as Record<string, unknown>).message
  const message = redactGitText(typeof raw === 'string' ? raw : '')
  if (reason === 'project_busy') return projectBusyResponse(failure as unknown as ProjectBusy)
  if (reason === 'git_error' || reason === 'git_failed') {
    const kind = isGitFailure(failure) ? failure.gitError.kind : 'command_failed'
    return repoErrorResponse({ kind, message })
  }
  if (reason === 'project_unknown') return jsonError(404, 'not_found', NOT_FOUND_MESSAGE)
  if (reason === 'vc_off') return jsonError(409, 'version_control_off', VERSION_CONTROL_OFF_MESSAGE)
  if (reason === 'project_unavailable') return jsonError(409, 'project_unavailable', PROJECT_UNAVAILABLE_MESSAGE)
  if (reason === 'identity_required') {
    return jsonError(409, reason, message || 'Git needs your name and email before committing.', extrasOf(failure))
  }
  if (reason === 'run_failed' || reason === 'validation_not_started') {
    return jsonError(502, reason, message || 'The step failed.', extrasOf(failure))
  }
  const status = BAD_REQUEST.has(reason) ? 400 : NOT_FOUND.has(reason) ? 404 : CONFLICT.has(reason) ? 409 : 500
  return jsonError(status, reason, message || reason, extrasOf(failure))
}

/* ------------------------------------------------------- promotion responses */

const BLOCKED_MERGE_MESSAGE = 'Deployed, but the environment branch was not updated.'
const DIVERGED_MESSAGE = 'The branches must be reconciled by you.'

/**
 * A started promotion: 202 with the Promotion state and latest run. A Feature_Branch merge conflict is a
 * 409 `merge_conflict` that still carries the promotion, run, and the conflicting stories and files (R21.1, R21.2).
 */
export function startPromotionResponse(result: StartPromotionResult): NextResponse {
  if (!result.ok) return pipelineFailureResponse(result)
  if (result.outcome === 'blocked') {
    return jsonError(409, 'merge_conflict', 'A feature branch conflicts with the promotion branch. Resolve it, then retry.', {
      promotion: result.promotion,
      run: result.run,
      conflicts: result.conflicts,
    })
  }
  return NextResponse.json({ promotion: result.promotion, run: result.run, push: result.push }, { status: 202 })
}

/**
 * A promotion step (validate, sync, confirm, cancel): `status` with the promotion and run. A promotion that
 * ended `blocked_merge` is a 409 that still carries both records (R14.8).
 */
export function promotionStepResponse(result: PromotionStepResult | ConfirmResult, status: 200 | 202): NextResponse {
  if (!result.ok) return pipelineFailureResponse(result)
  if (result.promotion.state === 'blocked_merge') {
    return jsonError(409, 'blocked_merge', BLOCKED_MERGE_MESSAGE, { promotion: result.promotion, run: result.run })
  }
  return NextResponse.json({ promotion: result.promotion, run: result.run }, { status })
}

/** A retried promotion: 202 when it continued; 409 when it is blocked again or the branches diverged (R21.7). */
export function retryPromotionResponse(result: RetryResult): NextResponse {
  if (!result.ok) return pipelineFailureResponse(result)
  if (result.outcome === 'diverged') {
    return jsonError(409, 'branches_diverged', DIVERGED_MESSAGE, { promotion: result.promotion, run: result.run })
  }
  if (result.outcome === 'blocked') {
    return jsonError(409, 'merge_conflict', 'A feature branch still conflicts with the promotion branch.', {
      promotion: result.promotion,
      run: result.run,
      conflicts: result.conflicts,
    })
  }
  return NextResponse.json({ promotion: result.promotion, run: result.run }, { status: 202 })
}
