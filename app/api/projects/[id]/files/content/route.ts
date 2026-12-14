import { NextResponse } from 'next/server'

import { requiredQuery, withFilesProject } from '@/lib/api/files-errors'
import { fileOptionsFor } from '@/lib/projects/file-options'
import { readFileView } from '@/lib/projects/files'
import { highlight } from '@/lib/projects/highlight'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

/**
 * One file for the Source_Viewer: `?path=<root-relative file>` (R5.5, R5.6, R5.8). Text files
 * carry highlighted, escaped `html` with line numbers; large or binary files carry only size
 * and kind. Paths outside the Package_Directories are rejected (R5.9).
 */
export async function GET(request: Request, { params }: RouteContext) {
  const { id } = await params
  const file = requiredQuery(request, 'path')
  return withFilesProject(id, async (project) => {
    if (!file.ok) return file.response
    const view = await readFileView(project, file.value, await fileOptionsFor(project))
    if (view.kind === 'text' && view.text !== undefined) view.html = await highlight(view.text, view.language)
    return NextResponse.json(view)
  })
}
