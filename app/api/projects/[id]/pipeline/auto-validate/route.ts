import { NextResponse } from 'next/server'
import { z } from 'zod'

import { jsonError, parseJsonBody } from '@/lib/api/errors'
import { withGitProject } from '@/lib/api/git-errors'
import { pipelineFailureResponse } from '@/lib/api/pipeline-errors'
import { getPipelineService } from '@/lib/pipeline/pipelines'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

const Body = z.object({ on: z.boolean(), stageId: z.string().min(1).optional() })

/**
 * Turns auto-validate on or off for the whole pipeline, or for one stage when `stageId` is given (R18.2).
 * Off by default. This only flips a flag; it never validates or deploys (R18.3).
 */
export async function POST(request: Request, { params }: RouteContext) {
  const { id } = await params
  const body = await parseJsonBody(request, Body)
  if (!body.ok) return body.response
  return withGitProject(id, null, async (project) => {
    const pipelines = getPipelineService()
    const pipeline = await pipelines.get(project.id)
    if (!pipeline) return jsonError(409, 'no_pipeline', 'This project has no pipeline.')
    const { on, stageId } = body.value
    if (stageId !== undefined && !pipeline.stages.some((s) => s.id === stageId)) {
      return jsonError(404, 'not_found', 'That stage is not part of the pipeline.')
    }
    const result = await pipelines.setAutoValidate(pipeline.id, on, stageId)
    if (!result.ok) return pipelineFailureResponse(result)
    return NextResponse.json({ pipeline: await pipelines.get(project.id) })
  })
}
