/**
 * Maps Git route failures to HTTP responses (design, "Error Handling", Part 2a Git rows) and
 * guards every project Git route (project exists, available, Version_Control on, Project_Lock free).
 *
 * | Failure                                                                      | Status |
 * |------------------------------------------------------------------------------|--------|
 * | `not_allowed`, `bad_cwd`, `invalid_path`, `invalid_branch`, `invalid_remote`, | 400    |
 * |   `invalid_ref`, `empty_message`, `nothing_staged`, `invalid_label`,         |        |
 * |   `empty_name`, `bad_email`                                                  |        |
 * | `auth_failed`                                                                | 401    |
 * | `project_unknown`, project not found                                         | 404    |
 * | `not_installed`, `not_a_repo`, `identity_required`, `dirty_tree`,            | 409    |
 * |   `non_fast_forward`, `conflict`, `no_remote`, `no_upstream`, `no_commits`,  |        |
 * |   `detached_head`, `project_busy`, `project_unavailable`,                    |        |
 * |   `version_control_off`, `not_empty`, `already_repo`, `register_failed`      |        |
 * | `timeout`                                                                    | 504    |
 * | `command_failed`                                                             | 502    |
 */

import type { NextResponse } from 'next/server'

import { redactGitText } from '../git/redact'
import type { RepoError, RepoErrorKind } from '../git/repo'
import type { EnableVcFailure } from '../git/vc-mode'
import { describeProjectBusy, getProjectLock, type ProjectBusy } from '../projects/lock'
import { getProjectRegistry } from '../projects/registry'
import type { LocalProject } from '../projects/types'
import { jsonError, withApiErrors, type ApiErrorBody } from './errors'
import { PROJECT_UNAVAILABLE_MESSAGE } from './project-errors'

export const NOT_FOUND_MESSAGE = 'The project was not found.'
export const VERSION_CONTROL_OFF_MESSAGE = 'Version control is off for this project.'
export const GIT_INSTALL_MESSAGE = 'Git is required. Install it from https://git-scm.com/downloads.'

const REPO_ERROR_STATUS: Record<RepoErrorKind, number> = {
  not_installed: 409,
  not_allowed: 400,
  bad_cwd: 400,
  timeout: 504,
  auth_failed: 401,
  not_a_repo: 409,
  conflict: 409,
  non_fast_forward: 409,
  dirty_tree: 409,
  command_failed: 502,
  invalid_path: 400,
  invalid_branch: 400,
  invalid_remote: 400,
  invalid_ref: 400,
  empty_message: 400,
  nothing_staged: 400,
  no_remote: 409,
  no_upstream: 409,
  no_commits: 409,
  detached_head: 409,
}

export function repoErrorStatus(kind: RepoErrorKind): number {
  return REPO_ERROR_STATUS[kind]
}

function gitMessage(kind: RepoErrorKind, message: string): string {
  const text = redactGitText(message)
  if (kind === 'not_installed') return `${text.trim() === '' ? 'Git was not found.' : text} ${GIT_INSTALL_MESSAGE}`.trim()
  if (kind === 'timeout') return text.trim() === '' ? 'The Git command timed out.' : text
  if (kind === 'not_allowed') return 'That Git operation is not allowed.'
  return text.trim() === '' ? 'The Git command failed.' : text
}

/** The response for a failed RepoResult. */
export function repoErrorResponse(error: RepoError): NextResponse<ApiErrorBody> {
  const extra: Record<string, unknown> = { kind: error.kind }
  if (error.files) extra.files = error.files
  return jsonError(repoErrorStatus(error.kind), error.kind, gitMessage(error.kind, error.message), extra)
}

export function projectBusyResponse(busy: ProjectBusy): NextResponse<ApiErrorBody> {
  return jsonError(409, 'project_busy', describeProjectBusy(busy), { heldBy: busy.heldBy })
}

/** The response for a refused version-control, identity, or clone request. */
export function vcFailureResponse(failure: EnableVcFailure): NextResponse<ApiErrorBody> {
  switch (failure.reason) {
    case 'project_busy':
      return projectBusyResponse(failure)
    case 'project_unknown':
      return jsonError(404, 'not_found', NOT_FOUND_MESSAGE)
    case 'unavailable':
      return jsonError(409, 'project_unavailable', PROJECT_UNAVAILABLE_MESSAGE, { detail: redactGitText(failure.message) })
    case 'git_failed':
      return repoErrorResponse({ kind: failure.gitError.kind, message: failure.message })
    case 'identity_required':
      return jsonError(409, 'identity_required', failure.message, { missing: failure.missing })
    case 'not_empty':
    case 'already_repo':
    case 'not_a_repo':
    case 'register_failed':
      return jsonError(409, failure.reason, redactGitText(failure.message))
    case 'invalid_remote':
    case 'invalid_label':
    case 'invalid_path':
    case 'empty_name':
    case 'bad_email':
      return jsonError(400, failure.reason, redactGitText(failure.message))
  }
}

/**
 * Runs `fn` for a project that exists, is available, and has Version_Control on.
 * With an `operation`, `fn` also runs under the Project_Lock and a held lock is a 409
 * `project_busy` (R14.11). Pass `null` for read-only actions, or for actions whose
 * service takes the lock itself.
 */
export function withGitProject(
  id: string,
  operation: string | null,
  fn: (project: LocalProject) => Promise<Response>,
): Promise<Response> {
  return withApiErrors(async () => {
    const registry = getProjectRegistry()
    const project = await registry.get(id)
    if (!project) return jsonError(404, 'not_found', NOT_FOUND_MESSAGE)
    const availability = await registry.availability(project)
    if (!availability.available) {
      return jsonError(409, 'project_unavailable', PROJECT_UNAVAILABLE_MESSAGE, { cause: availability.reason })
    }
    if (!project.versionControl) return jsonError(409, 'version_control_off', VERSION_CONTROL_OFF_MESSAGE)
    if (operation === null) return fn(project)
    const held = await getProjectLock().withLock(project.id, operation, () => fn(project))
    return held.ok ? held.value : projectBusyResponse(held)
  })
}
