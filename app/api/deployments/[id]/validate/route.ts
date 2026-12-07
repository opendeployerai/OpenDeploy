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

const ValidateBody = z.object({
  // Ignored for production targets, which always use RunLocalTests (Req 9.3, 9.4).
  testLevel: z.enum(['NoTestRun', 'RunLocalTests', 'RunAllTestsInOrg']).optional(),
})

/**
 * Runs the four checks with live data and, when they pass, starts a
 * Check_Only_Validation (Req 9.1, 9.2). The Job_Monitor stores the result.
 * Responds 202 with `{ ok: true, checks, deployment }`; failed checks are a 409
 * with `checks` in the body.
 */
export async function POST(request: Request, { params }: RouteContext) {
  const { id } = await params
  const body = await parseOptionalJsonBody(request, ValidateBody)
  if (!body.ok) return body.response
  return withApiErrors(async () => {
    const result = await getDeploymentService().validate(id, { testLevel: body.value.testLevel })
    if (!result.ok) return deploymentFailureResponse(id, result)
    return NextResponse.json(
      { ok: true, checks: result.checks, deployment: toDeploymentResource(result.deployment) },
      { status: 202 },
    )
  })
}
