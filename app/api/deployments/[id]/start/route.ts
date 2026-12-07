import { NextResponse } from 'next/server'
import { z } from 'zod'

import { deploymentFailureResponse } from '@/lib/api/deployment-errors'
import { parseOptionalJsonBody, withApiErrors } from '@/lib/api/errors'
import { getDeploymentService } from '@/lib/deployments/service'
import { toDeploymentResource } from '@/lib/deployments/view'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

const StartBody = z.object({
  /** The target Environment's label, typed by the Local_User. Required for production (Req 11.4). */
  confirmLabel: z.string().max(1000).optional(),
  // Ignored for production targets, which always use RunLocalTests (Req 11.2).
  testLevel: z.enum(['NoTestRun', 'RunLocalTests', 'RunAllTestsInOrg']).optional(),
})

/**
 * Starts a queued deployment through the run gate (Req 10.1, 10.2, 10.11, 11.1–11.5).
 * Responds 202 with the running deployment. A refused start keeps the
 * deployment queued and returns the run-gate reasons.
 */
export async function POST(request: Request, { params }: RouteContext) {
  const { id } = await params
  const body = await parseOptionalJsonBody(request, StartBody)
  if (!body.ok) return body.response
  return withApiErrors(async () => {
    const result = await getDeploymentService().start(id, {
      typedLabel: body.value.confirmLabel ?? null,
      testLevel: body.value.testLevel,
    })
    if (!result.ok) return deploymentFailureResponse(id, result)
    return NextResponse.json(
      { deployment: toDeploymentResource(result.deployment), plan: result.plan },
      { status: 202 },
    )
  })
}
