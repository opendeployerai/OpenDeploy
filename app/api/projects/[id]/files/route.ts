import { NextResponse } from 'next/server'

import { withFilesProject } from '@/lib/api/files-errors'
import { fileOptionsFor } from '@/lib/projects/file-options'
import { listDir } from '@/lib/projects/files'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

/**
 * The entries of one folder: `?dir=<root-relative folder>`, or no `dir` for the
 * Package_Directories (R5.1, R5.2). Files of a Local_Change carry `changeKind` (R5.4).
 */
export async function GET(request: Request, { params }: RouteContext) {
  const { id } = await params
  const dir = new URL(request.url).searchParams.get('dir') ?? ''
  return withFilesProject(id, async (project) => {
    const entries = await listDir(project, dir, dir === '' ? undefined : await fileOptionsFor(project))
    return NextResponse.json({ dir, entries })
  })
}
