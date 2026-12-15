import { NextResponse } from 'next/server'
import { z } from 'zod'

import { approvalNotFound, approvalView, approveFailureResponse, loadApproval } from '@/lib/api/approvals'
import { parseJsonBody, withApiErrors } from '@/lib/api/errors'
import { getConfig } from '@/lib/config'
import { toDeploymentResource } from '@/lib/deployments/view'
import { getStorage } from '@/lib/storage'
import { getMcpServices } from '@/mcp/services'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

const ApproveBody = z.object({
  /** The target Environment's label, typed by the Local_User (R7.7). */
  typedLabel: z.string().max(1000),
})

/**
 * Approves a pending Approval_Request from the OpenDeployer UI (R7.7 to R7.10,
 * R25.4). The typed label must match the target label exactly; the service
 * re-checks the binding and starts the deployment through the run gate.
 */
export async function POST(request: Request, { params }: RouteContext) {
  const { id } = await params
  const body = await parseJsonBody(request, ApproveBody)
  if (!body.ok) return body.response
  return withApiErrors(async () => {
    const storage = getStorage()
    const { approvals } = getMcpServices()
    // The other mode's requests are not found, and cannot be approved from here.
    if (!(await loadApproval(storage, approvals, id, getConfig().orgSource))) return approvalNotFound()
    const result = await approvals.approve(id, body.value.typedLabel, { kind: 'ui' })
    if (!result.ok) return approveFailureResponse(storage, approvals, id, result)
    const resource = toDeploymentResource(result.deployment, await storage.approvals.list({ deploymentId: result.deployment.id }))
    return NextResponse.json({
      approval: await approvalView(storage, result.request),
      deployment: resource,
      plan: result.plan,
    })
  })
}
