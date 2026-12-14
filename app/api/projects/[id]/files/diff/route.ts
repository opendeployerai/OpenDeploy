import { NextResponse } from 'next/server'

import { jsonError } from '@/lib/api/errors'
import { requiredQuery, withFilesProject } from '@/lib/api/files-errors'
import { repoErrorResponse } from '@/lib/api/git-errors'
import { NO_BASELINE_MESSAGE } from '@/lib/projects/local-changes'
import { readFileDiff } from '@/lib/projects/file-diff'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

/**
 * Baseline and current text of one file: `?path=<root-relative file>` (R4.3, R5.7). The
 * baseline is the file at HEAD with Version_Control on, else the Retrieve_Snapshot. Without a
 * Retrieve_Snapshot the response is 409 `no_baseline`. Paths outside the Package_Directories
 * are rejected (R5.9).
 */
export async function GET(request: Request, { params }: RouteContext) {
  const { id } = await params
  const file = requiredQuery(request, 'path')
  return withFilesProject(id, async (project) => {
    if (!file.ok) return file.response
    const result = await readFileDiff(project, file.value)
    if (result.ok) return NextResponse.json(result.diff)
    if (result.reason === 'git_error') return repoErrorResponse(result.error)
    return jsonError(409, 'no_baseline', NO_BASELINE_MESSAGE, { offerRetrieve: true })
  })
}
