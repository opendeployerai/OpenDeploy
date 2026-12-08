import { withGitProject } from '@/lib/api/git-errors'
import { retryPromotionResponse } from '@/lib/api/pipeline-errors'
import { getPromotionRunner } from '@/lib/pipeline/promotion-runner'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string; pid: string }>
}

/**
 * Retries a promotion paused in `conflict` after the user resolved it (R21.3-R21.7). 202 with the promotion and
 * the new run; 409 `merge_conflict` or `branches_diverged` when it is blocked again.
 */
export async function POST(_request: Request, { params }: RouteContext) {
  const { id, pid } = await params
  return withGitProject(id, null, async (project) => {
    return retryPromotionResponse(await getPromotionRunner().retry(project.id, pid))
  })
}
