import { NextResponse } from 'next/server'
import { z } from 'zod'

import { jsonError, parseJsonBody } from '@/lib/api/errors'
import { withGitProject } from '@/lib/api/git-errors'
import { startPromotionResponse } from '@/lib/api/pipeline-errors'
import { redactGitText } from '@/lib/git/redact'
import { gitAncestry, missingStories } from '@/lib/pipeline/missing'
import { getPromotionRunner } from '@/lib/pipeline/promotion-runner'
import { orderedStages } from '@/lib/pipeline/status'
import { getStorage } from '@/lib/storage'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

const StartBody = z.object({
  destStageId: z.string().min(1),
  storyIds: z.array(z.string().min(1)).max(500),
  /** The stage the stories come from; defaults to the Production_Stage, the highest stage. */
  sourceStageId: z.string().min(1).optional(),
})

/** The stories missing in `?destStageId=`: present in a higher stage and confirmed by Git (R22.1, R22.2). */
export async function GET(request: Request, { params }: RouteContext) {
  const { id } = await params
  const destStageId = new URL(request.url).searchParams.get('destStageId')
  if (!destStageId) return jsonError(400, 'invalid_query', 'destStageId is required.')
  return withGitProject(id, null, async (project) => {
    const storage = getStorage()
    const pipeline = await storage.pipelines.get(project.id)
    if (!pipeline) return jsonError(409, 'no_pipeline', 'This project has no pipeline.')
    if (!pipeline.stages.some((s) => s.id === destStageId)) {
      return jsonError(400, 'invalid_stage', 'The destination stage is not part of the pipeline.')
    }
    const [stories, statuses] = await Promise.all([
      storage.userStories.list(project.id),
      storage.storyStageStatuses.forProject(project.id),
    ])
    try {
      const missing = await missingStories(pipeline, destStageId, statuses, stories, gitAncestry(project.root))
      return NextResponse.json({ stories: missing })
    } catch (error) {
      return jsonError(502, 'git_failed', redactGitText(error instanceof Error ? error.message : 'Git could not check the stories.'))
    }
  })
}

/** Starts a Back_Promotion into a lower stage (R22.3-R22.5). Same 202 and 409 contract as `POST promotions`. */
export async function POST(request: Request, { params }: RouteContext) {
  const { id } = await params
  const body = await parseJsonBody(request, StartBody)
  if (!body.ok) return body.response
  return withGitProject(id, null, async (project) => {
    let sourceStageId = body.value.sourceStageId
    if (sourceStageId === undefined) {
      const pipeline = await getStorage().pipelines.get(project.id)
      if (!pipeline) return jsonError(409, 'no_pipeline', 'This project has no pipeline.')
      sourceStageId = orderedStages(pipeline).at(-1)?.id ?? ''
    }
    const result = await getPromotionRunner().start({
      projectId: project.id,
      sourceStageId,
      destStageId: body.value.destStageId,
      storyIds: body.value.storyIds,
      backPromotion: true,
    })
    return startPromotionResponse(result)
  })
}
