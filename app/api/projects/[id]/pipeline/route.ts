import { NextResponse } from 'next/server'
import { z } from 'zod'

import { parseJsonBody } from '@/lib/api/errors'
import { withGitProject } from '@/lib/api/git-errors'
import { pipelineFailureResponse } from '@/lib/api/pipeline-errors'
import { getPipelineService } from '@/lib/pipeline/pipelines'
import { createStageStatusService } from '@/lib/pipeline/status'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

const SaveBody = z.object({
  stages: z
    .array(
      z.object({
        environmentId: z.string().min(1),
        envBranch: z.string().max(255),
        autoValidate: z.boolean().optional(),
      }),
    )
    .max(50),
  mainBranch: z.string().min(1).max(255),
})

/** The pipeline, its stages with runnability, and the story board; all `null` before a pipeline is saved (R13.10, R23.6). */
export async function GET(_request: Request, { params }: RouteContext) {
  const { id } = await params
  return withGitProject(id, null, async (project) => {
    const pipelines = getPipelineService()
    const pipeline = await pipelines.get(project.id)
    if (!pipeline) return NextResponse.json({ pipeline: null, stages: [], board: null })
    const [stages, board] = await Promise.all([pipelines.describe(project.id), createStageStatusService().board(project.id)])
    return NextResponse.json({ pipeline, stages: stages ?? [], board })
  })
}

/** Validates and saves the stage list; returns the Environment_Branches that do not exist yet (R13.1-R13.7). */
export async function POST(request: Request, { params }: RouteContext) {
  const { id } = await params
  const body = await parseJsonBody(request, SaveBody)
  if (!body.ok) return body.response
  return withGitProject(id, null, async (project) => {
    const result = await getPipelineService().save({ projectId: project.id, ...body.value })
    if (!result.ok) return pipelineFailureResponse(result)
    return NextResponse.json({ pipeline: result.pipeline, missingBranches: result.missingBranches })
  })
}
