import { NextResponse } from 'next/server'

import { deploymentFailureResponse } from '@/lib/api/deployment-errors'
import { withApiErrors } from '@/lib/api/errors'
import { getDeploymentService } from '@/lib/deployments/service'
import { toDeploymentResource } from '@/lib/deployments/view'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

/**
 * Requests cancellation of a running Deploy_Job (Req 10.8). Responds 202: the
 * status becomes canceled only when a later report says so (Req 10.9).
 */
export async function POST(_request: Request, { params }: RouteContext) {
  const { id } = await params
  return withApiErrors(async () => {
    const result = await getDeploymentService().cancel(id)
    if (!result.ok) return deploymentFailureResponse(id, result)
    return NextResponse.json({ deployment: toDeploymentResource(result.deployment) }, { status: 202 })
  })
}
