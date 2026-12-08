import { withGitProject } from '@/lib/api/git-errors'
import { promotionStepResponse } from '@/lib/api/pipeline-errors'
import { getPromotionRunner } from '@/lib/pipeline/promotion-runner'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string; pid: string }>
}

/** Advances a promotion from its stored validation or deploy result, as far as it can go. Safe to repeat. */
export async function POST(_request: Request, { params }: RouteContext) {
  const { id, pid } = await params
  return withGitProject(id, null, async (project) => {
    return promotionStepResponse(await getPromotionRunner().sync(project.id, pid), 200)
  })
}
