import { NextResponse } from 'next/server'

import { withFilesProject } from '@/lib/api/files-errors'
import { SEARCH_LIMIT, searchFiles } from '@/lib/projects/files'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

/** Up to 200 file paths in the Package_Directories whose name or path contains `?q=` (R5.3). */
export async function GET(request: Request, { params }: RouteContext) {
  const { id } = await params
  const query = new URL(request.url).searchParams.get('q') ?? ''
  return withFilesProject(id, async (project) => {
    const paths = await searchFiles(project, query, SEARCH_LIMIT)
    return NextResponse.json({ query, paths, limit: SEARCH_LIMIT, truncated: paths.length >= SEARCH_LIMIT })
  })
}
