import { NextResponse } from 'next/server'

import { jsonError } from '@/lib/api/errors'
import { withGitProject } from '@/lib/api/git-errors'
import { createRunRecorder } from '@/lib/pipeline/runs'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string; rid: string }>
}

/** One Pipeline_Run: merge results, validation, deploy status, and the step log (R15.5). */
export async function GET(_request: Request, { params }: RouteContext) {
  const { id, rid } = await params
  return withGitProject(id, null, async (project) => {
    const detail = await createRunRecorder().detail(project.id, rid)
    if (!detail) return jsonError(404, 'not_found', 'That run was not found.')
    return NextResponse.json(detail)
  })
}
