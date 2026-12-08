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

const Body = z.object({ orderedStageIds: z.array(z.string().min(1)).min(1).max(50) })

/** Reorders the stages; the new last stage becomes the Production_Stage (R13.9). */
export async function POST(request: Request, { params }: RouteContext) {
  const { id } = await params
  const body = await parseJsonBody(request, Body)
  if (!body.ok) return body.response
  return withGitProject(id, null, async (project) => {
    const result = await getPipelineService().reorder(project.id, body.value.orderedStageIds)
    if (!result.ok) return pipelineFailureResponse(result)
    return NextResponse.json({ pipeline: result.pipeline })
  })
}
