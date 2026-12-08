import { NextResponse } from 'next/server'
import { z } from 'zod'

import { parseJsonBody } from '@/lib/api/errors'
import { withGitProject } from '@/lib/api/git-errors'
import { pipelineFailureResponse } from '@/lib/api/pipeline-errors'
import { getPipelineService } from '@/lib/pipeline/pipelines'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

const Body = z.object({ branches: z.array(z.string().min(1).max(255)).min(1).max(50) })

/** Creates the confirmed missing Environment_Branches from the Main_Branch tip (R13.5, R13.6). */
export async function POST(request: Request, { params }: RouteContext) {
  const { id } = await params
  const body = await parseJsonBody(request, Body)
  if (!body.ok) return body.response
  return withGitProject(id, null, async (project) => {
    const result = await getPipelineService().createMissingBranches(project.id, body.value.branches)
    if (!result.ok) return pipelineFailureResponse(result)
    return NextResponse.json({ created: result.created, errors: result.errors })
  })
}
