import { z } from 'zod'

import { parseOptionalJsonBody } from '@/lib/api/errors'
import { withGitProject } from '@/lib/api/git-errors'
import { promotionStepResponse } from '@/lib/api/pipeline-errors'
import { getPromotionRunner } from '@/lib/pipeline/promotion-runner'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string; pid: string }>
}

const Body = z.object({ testLevel: z.enum(['NoTestRun', 'RunLocalTests', 'RunAllTestsInOrg']).optional() })

/** Starts the Check_Only_Validation of a merged promotion (R14.4, R14.5). 202; poll `sync` or the run for the result. */
export async function POST(request: Request, { params }: RouteContext) {
  const { id, pid } = await params
  const body = await parseOptionalJsonBody(request, Body)
  if (!body.ok) return body.response
  return withGitProject(id, null, async (project) => {
    return promotionStepResponse(await getPromotionRunner().validate(project.id, pid, body.value), 202)
  })
}
