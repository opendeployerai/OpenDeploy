import { NextResponse } from 'next/server'
import { z } from 'zod'

import { parseJsonBody } from '@/lib/api/errors'
import { repoErrorResponse, withGitProject } from '@/lib/api/git-errors'
import { stage, unstage } from '@/lib/git/repo'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

const StageBody = z.object({
  op: z.enum(['stage', 'unstage']),
  paths: z.array(z.string().min(1).max(4096)).min(1).max(5000),
})

/** Stages or unstages files; every path is contained in the Project_Root first (R10.1). */
export async function POST(request: Request, { params }: RouteContext) {
  const { id } = await params
  const body = await parseJsonBody(request, StageBody)
  if (!body.ok) return body.response
  const { op, paths } = body.value
  return withGitProject(id, `git.${op}`, async (project) => {
    const result = op === 'stage' ? await stage(project.root, paths) : await unstage(project.root, paths)
    if (!result.ok) return repoErrorResponse(result.error)
    return NextResponse.json({ op, paths })
  })
}
