import { NextResponse } from 'next/server'

import { serviceFailureResponse } from '@/lib/api/deployment-errors'
import { jsonError, withApiErrors } from '@/lib/api/errors'
import { getConfig } from '@/lib/config'
import { getDeploymentService } from '@/lib/deployments/service'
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
 */
export async function GET(_request: Request, { params }: RouteContext) {
  const { id } = await params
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
        source.provider ? { source: source.provider } : {},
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
