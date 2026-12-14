import { NextResponse } from 'next/server'

import { serviceFailureResponse } from '@/lib/api/deployment-errors'
import { jsonError, withApiErrors } from '@/lib/api/errors'
import { getConfig } from '@/lib/config'
import { getDeploymentService } from '@/lib/deployments/service'
import { historySidesFor, liveFlag } from '@/lib/org-history/history-sides'
import { compareChanges, type ChangeComparison } from '@/lib/salesforce/compare'
import { redactText } from '@/lib/salesforce/redact'
import { getStorage } from '@/lib/storage'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

/**
 * Compares the deployment's selected changes between its source and target
 * orgs (Req 8.1–8.4): `{ comparisons }`, in selection order. A change that
 * cannot be retrieved is `could-not-compare` with the CLI message.
 * A project source reads its side from the project files and retrieves only
 * the target (R5.1); an unavailable project is a 409 (R1.7).
 * Org sides with current tracked history are read from it, and each
 * comparison's `origins` says where each side came from (R11.2 to R11.4);
 * `?live=1` retrieves every side (R11.5).
 */
export async function GET(request: Request, { params }: RouteContext) {
  const { id } = await params
  const live = liveFlag(new URL(request.url).searchParams.get('live'))
  return withApiErrors(async () => {
    const deployment = await getStorage().deployments.get(id)
    if (!deployment || deployment.mode !== getConfig().orgSource) {
      return jsonError(404, 'not_found', 'Deployment not found.')
    }
    const changeIds = deployment.changes.map((change) => change.id)
    let comparisons: ChangeComparison[] = []
    if (changeIds.length > 0) {
      const source = await getDeploymentService().compareSource(id)
      if (!source.ok) return serviceFailureResponse(source)
      comparisons = await compareChanges(
        { sourceOrg: deployment.sourceUsername, targetOrg: deployment.targetUsername, changeIds },
        {
          ...(source.provider ? { source: source.provider } : {}),
          historySides: await historySidesFor({
            sourceEnvId: source.provider ? null : deployment.sourceEnvId,
            targetEnvId: deployment.targetEnvId,
            live,
          }),
        },
      )
    }
    return NextResponse.json({
      comparisons: comparisons.map((comparison) =>
        comparison.status === 'could-not-compare'
          ? { ...comparison, message: redactText(comparison.message) }
          : comparison,
      ),
    })
  })
}
