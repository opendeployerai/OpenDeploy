import { NextResponse } from 'next/server'

import { jsonError, withApiErrors } from '@/lib/api/errors'
import { originsFor } from '@/lib/agent/origins'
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
    const storage = getStorage()
    const deployment = await storage.deployments.get(id)
    if (!deployment || deployment.mode !== getConfig().orgSource) {
      return jsonError(404, 'not_found', 'Deployment not found.')
    }
    // `approval` and the derived `awaiting_approval` display status (R7.4).
    const [approvals, origins] = await Promise.all([
      storage.approvals.list({ deploymentId: id }),
      originsFor('deployment', [id], { storage }),
    ])
    const resource = toDeploymentResource(deployment, approvals)
    // The creating Agent, or null for the Local_User (R25.5).
    resource.startedBy = origins.get(id) ?? null
    if (deployment.source.kind !== 'org') {
      const current = await getDeploymentService().currentSelectionHash(id)
      // An unavailable project leaves the stored hash, which never matches a file hash: the review shows it stale.
      if (current.ok) resource.currentSelectionHash = current.hash
    }
    return NextResponse.json({ deployment: resource })
  })
}
