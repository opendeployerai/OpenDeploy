import { NextResponse } from 'next/server'

import { deploymentFailureResponse } from '@/lib/api/deployment-errors'
import { withApiErrors } from '@/lib/api/errors'
import { getDeploymentService } from '@/lib/deployments/service'
import { toDeploymentResource } from '@/lib/deployments/view'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

/** Moves a draft with at least one selected change to queued (Req 6.11). */
export async function POST(_request: Request, { params }: RouteContext) {
  const { id } = await params
  return withApiErrors(async () => {
    const result = await getDeploymentService().queue(id)
    if (!result.ok) return deploymentFailureResponse(id, result)
    return NextResponse.json({ deployment: toDeploymentResource(result.deployment) })
  })
}
