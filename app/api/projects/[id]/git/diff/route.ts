import { NextResponse } from 'next/server'

import { jsonError } from '@/lib/api/errors'
import { repoErrorResponse, withGitProject } from '@/lib/api/git-errors'
import { diffFile } from '@/lib/git/repo'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

/** The line diff of one file: `?path=<relative path>&staged=1` for the staged side (R9.3). */
export async function GET(request: Request, { params }: RouteContext) {
  const { id } = await params
  const query = new URL(request.url).searchParams
  const file = query.get('path')
  const staged = query.get('staged')
  return withGitProject(id, null, async (project) => {
    if (file === null || file === '') return jsonError(400, 'invalid_query', 'The path query parameter is required.')
    const result = await diffFile(project.root, file, { staged: staged === '1' || staged === 'true' })
    if (!result.ok) return repoErrorResponse(result.error)
    return NextResponse.json({ path: file, staged: staged === '1' || staged === 'true', diff: result.value })
  })
}
