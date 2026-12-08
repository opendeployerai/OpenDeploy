import { NextResponse } from 'next/server'
import { z } from 'zod'

import { jsonError, parseOptionalJsonBody } from '@/lib/api/errors'
import { withGitProject } from '@/lib/api/git-errors'
import { pipelineFailureResponse } from '@/lib/api/pipeline-errors'
import { getAutoValidatePoller } from '@/lib/pipeline/auto-validate'
import { getPipelineService } from '@/lib/pipeline/pipelines'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

const Body = z.object({ stageId: z.string().min(1).optional() })

/**
 * Without `stageId`: the offers, meaning the enabled stages whose branch head has no validation yet (R18.2).
 * With `stageId`: runs that stage head's Check_Only_Validation and answers 202 with the deployment.
 * This route only validates; it never starts a deployment (R18.3).
 */
export async function POST(request: Request, { params }: RouteContext) {
  const { id } = await params
  const body = await parseOptionalJsonBody(request, Body)
  if (!body.ok) return body.response
  return withGitProject(id, null, async (project) => {
    const pipeline = await getPipelineService().get(project.id)
    if (!pipeline) return jsonError(409, 'no_pipeline', 'This project has no pipeline.')
    const poller = getAutoValidatePoller()
    const { stageId } = body.value
    if (stageId === undefined) return NextResponse.json({ offers: await poller.check(pipeline.id) })
    if (!pipeline.stages.some((s) => s.id === stageId)) {
      return jsonError(404, 'not_found', 'That stage is not part of the pipeline.')
    }
    const result = await poller.validate(stageId)
    if (!result.ok) return pipelineFailureResponse(result)
    return NextResponse.json(
      { headCommit: result.headCommit, alreadyValidated: result.alreadyValidated, deployment: result.deployment },
      { status: 202 },
    )
  })
}
