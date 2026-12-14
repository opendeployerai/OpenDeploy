import { NextResponse } from 'next/server'
import { z } from 'zod'

import { parseJsonBody } from '@/lib/api/errors'
import { withGitProject } from '@/lib/api/git-errors'
import { pipelineFailureResponse } from '@/lib/api/pipeline-errors'
import { getPipelineService } from '@/lib/pipeline/pipelines'
import { anyRunActive, diagramStageFields } from '@/lib/pipeline/diagram-view'
import { projectRunsWithView } from '@/lib/pipeline/runs'
import { createStageStatusService } from '@/lib/pipeline/status'
import { getStorage } from '@/lib/storage'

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
        stageType: z.enum(['build', 'test', 'production']).optional(),
        /** The Environment id of the stage this one promotes into; null for production. */
        destinationEnvironmentId: z.string().min(1).nullable().optional(),
      }),
    )
    .max(50),
  mainBranch: z.string().min(1).max(255),
})

/**
 * The pipeline, its stages with runnability, and the story board; all `null` before a pipeline is saved (R13.10, R23.6).
 * Each stage also carries the Pipeline_Diagram fields (`status`, `latestRun`, `recentRuns`, `counts`, `availability`),
 * and `activeRun` tells the diagram to refresh every 3 seconds (pipeline-project-ux R1.5, R1.9, R1.10, R1.13).
 */
export async function GET(_request: Request, { params }: RouteContext) {
  const { id } = await params
  return withGitProject(id, null, async (project) => {
    const pipelines = getPipelineService()
    const pipeline = await pipelines.get(project.id)
    if (!pipeline) return NextResponse.json({ pipeline: null, stages: [], board: null, activeRun: false })
    const [described, board, runs] = await Promise.all([
      pipelines.describe(project.id),
      createStageStatusService().board(project.id),
      projectRunsWithView(getStorage(), project.id),
    ])
    const views = described ?? []
    const fields = diagramStageFields({
      stages: views,
      board: board ?? [],
      runs,
      availability: new Map(views.map((stage) => [stage.id, stage.availability])),
    })
    const stages = views.map((stage) => ({ ...stage, ...fields.get(stage.id)! }))
    return NextResponse.json({ pipeline, stages, board, activeRun: anyRunActive(runs) })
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
