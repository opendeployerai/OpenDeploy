/**
 * Guard and error mapping for the project file routes (Files tab and Source_Viewer, R5).
 *
 * | Failure                                         | Status |
 * |-------------------------------------------------|--------|
 * | missing or empty query parameter                | 400 `invalid_query` |
 * | `outside_package` (R5.9)                        | 400    |
 * | `not_a_directory`, `not_a_file`                 | 400    |
 * | project not found, `not_found`                  | 404    |
 * | project unavailable, `not_a_project`            | 409 `project_unavailable` |
 */

import type { NextResponse } from 'next/server'

import { FilesError, type FilesErrorCode } from '../projects/files'
import { getProjectRegistry } from '../projects/registry'
import type { LocalProject } from '../projects/types'
import { jsonError, withApiErrors, type ApiErrorBody } from './errors'
import { NOT_FOUND_MESSAGE } from './git-errors'
import { PROJECT_UNAVAILABLE_MESSAGE } from './project-errors'

export function filesErrorStatus(code: FilesErrorCode): 400 | 404 | 409 {
  switch (code) {
    case 'outside_package':
    case 'not_a_directory':
    case 'not_a_file':
      return 400
    case 'not_found':
      return 404
    case 'not_a_project':
      return 409
  }
}

export function filesErrorResponse(error: FilesError): NextResponse<ApiErrorBody> {
  if (error.code === 'not_a_project') {
    return jsonError(409, 'project_unavailable', PROJECT_UNAVAILABLE_MESSAGE, { cause: 'not_a_project' })
  }
  return jsonError(filesErrorStatus(error.code), error.code, error.message)
}

/** The value of a required query parameter, or a 400 response. */
export function requiredQuery(request: Request, name: string): { ok: true; value: string } | { ok: false; response: Response } {
  const value = new URL(request.url).searchParams.get(name)
  if (value === null || value === '') {
    return { ok: false, response: jsonError(400, 'invalid_query', `The ${name} query parameter is required.`) }
  }
  return { ok: true, value }
}

/** Runs `fn` for a project that exists and is available; a thrown FilesError becomes its response. */
export function withFilesProject(id: string, fn: (project: LocalProject) => Promise<Response>): Promise<Response> {
  return withApiErrors(async () => {
    const registry = getProjectRegistry()
    const project = await registry.get(id)
    if (!project) return jsonError(404, 'not_found', NOT_FOUND_MESSAGE)
    const availability = await registry.availability(project)
    if (!availability.available) {
      return jsonError(409, 'project_unavailable', PROJECT_UNAVAILABLE_MESSAGE, { cause: availability.reason })
    }
    try {
      return await fn(project)
    } catch (error) {
      if (error instanceof FilesError) return filesErrorResponse(error)
      throw error
    }
  })
}
