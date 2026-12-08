import { z } from 'zod'

import { parseJsonBody } from '@/lib/api/errors'
import { withGitProject } from '@/lib/api/git-errors'
import { promotionStepResponse } from '@/lib/api/pipeline-errors'
import { getPromotionRunner } from '@/lib/pipeline/promotion-runner'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string; pid: string }>
}

const Body = z.object({ typedLabel: z.string().max(1000) })

/** Supplies the typed destination label for a production promotion; only this route leaves `awaiting_confirmation` (R14.5). */
export async function POST(request: Request, { params }: RouteContext) {
  const { id, pid } = await params
  const body = await parseJsonBody(request, Body)
  if (!body.ok) return body.response
  return withGitProject(id, null, async (project) => {
    return promotionStepResponse(await getPromotionRunner().confirm(project.id, pid, body.value.typedLabel), 202)
  })
}
