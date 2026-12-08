import { withGitProject } from '@/lib/api/git-errors'
import { promotionStepResponse } from '@/lib/api/pipeline-errors'
import { getPromotionRunner } from '@/lib/pipeline/promotion-runner'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string; pid: string }>
}

/** Cancels a promotion. The Environment_Branch is never changed (R14.7). */
export async function POST(_request: Request, { params }: RouteContext) {
  const { id, pid } = await params
  return withGitProject(id, null, async (project) => {
    return promotionStepResponse(await getPromotionRunner().cancel(project.id, pid), 200)
  })
}
