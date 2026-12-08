import { NextResponse } from 'next/server'

import { jsonError, withApiErrors } from '@/lib/api/errors'
import { getConfig } from '@/lib/config'
import { getDeploymentService } from '@/lib/deployments/service'
import { toDeploymentResource } from '@/lib/deployments/view'
import { getStorage } from '@/lib/storage'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

/**
 * One deployment of the current org data source mode; other modes' deployments are not found (Req 5.4, 5.5).
 * A project or promotion source also reports `currentSelectionHash`, the hash of the selected files on
 * disk now, so the review screen compares a validation against what the run gate compares (R6.4).
 */
export async function GET(_request: Request, { params }: RouteContext) {
  const { id } = await params
  return withApiErrors(async () => {
    const deployment = await getStorage().deployments.get(id)
    if (!deployment || deployment.mode !== getConfig().orgSource) {
      return jsonError(404, 'not_found', 'Deployment not found.')
    }
    const resource = toDeploymentResource(deployment)
    if (deployment.source.kind !== 'org') {
      const current = await getDeploymentService().currentSelectionHash(id)
      // An unavailable project leaves the stored hash, which never matches a file hash: the review shows it stale.
      if (current.ok) resource.currentSelectionHash = current.hash
    }
    return NextResponse.json({ deployment: resource })
  })
}
