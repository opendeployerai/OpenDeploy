import { NextResponse } from 'next/server'
import { z } from 'zod'

import { labelOrigins } from '@/lib/agent/origins'
import { parseJsonBody } from '@/lib/api/errors'
import { withGitProject } from '@/lib/api/git-errors'
import { startPromotionResponse } from '@/lib/api/pipeline-errors'
import { getPromotionRunner } from '@/lib/pipeline/promotion-runner'
import { createRunRecorder } from '@/lib/pipeline/runs'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

const StartBody = z.object({
  sourceStageId: z.string().min(1),
  /** Defaults to the source stage's Destination_Stage, the only stage a promotion may go to (R2.7). */
  destStageId: z.string().min(1).optional(),
  storyIds: z.array(z.string().min(1)).max(500),
})

/** The project's promotions, each with its latest run's status (R15.4, R17.2). */
export async function GET(_request: Request, { params }: RouteContext) {
  const { id } = await params
  return withGitProject(id, null, async (project) => {
    const promotions = await createRunRecorder().listPromotions(project.id)
    // `startedBy`: the creating Agent, or null for the Local_User (R25.5).
    return NextResponse.json({ promotions: await labelOrigins('promotion', promotions, { projectId: project.id }) })
  })
}

/**
 * Starts a Promotion (R14.1-R14.3). The runner holds the Project_Lock for the whole start, so a busy
 * project is a 409 `project_busy`. Answers 202 with the Promotion state and the latest run; a merge
 * conflict is a 409 that still carries both.
 */
export async function POST(request: Request, { params }: RouteContext) {
  const { id } = await params
  const body = await parseJsonBody(request, StartBody)
  if (!body.ok) return body.response
  return withGitProject(id, null, async (project) => {
    return startPromotionResponse(await getPromotionRunner().start({ projectId: project.id, ...body.value }))
  })
}
