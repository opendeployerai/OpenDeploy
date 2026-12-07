import { NextResponse } from 'next/server'

import { jsonError, withApiErrors } from '@/lib/api/errors'
import { getConfig } from '@/lib/config'
import { toDeploymentResource } from '@/lib/deployments/view'
import { getStorage } from '@/lib/storage'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

/** One deployment of the current org data source mode; other modes' deployments are not found (Req 5.4, 5.5). */
export async function GET(_request: Request, { params }: RouteContext) {
  const { id } = await params
  return withApiErrors(async () => {
    const deployment = await getStorage().deployments.get(id)
    if (!deployment || deployment.mode !== getConfig().orgSource) {
      return jsonError(404, 'not_found', 'Deployment not found.')
    }
    return NextResponse.json({ deployment: toDeploymentResource(deployment) })
  })
}
