import { NextResponse } from 'next/server'
import { z } from 'zod'

import { deploymentFailureResponse } from '@/lib/api/deployment-errors'
import { parseJsonBody, withApiErrors } from '@/lib/api/errors'
import { getDeploymentService } from '@/lib/deployments/service'
import { toDeploymentResource } from '@/lib/deployments/view'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

const SelectionBody = z.object({
  // Ids are `Type:FullName`; the service checks them against the source's listing (Req 7.7, 7.8).
  changeIds: z.array(z.string().min(1).max(300)).max(10_000),
})

/**
 * Replaces a draft's selection, which discards its stored validation (Req 9.8).
 * When the source cannot be listed, the saved selection is unchanged (Req 7.11).
 */
export async function PUT(request: Request, { params }: RouteContext) {
  const { id } = await params
  const body = await parseJsonBody(request, SelectionBody)
  if (!body.ok) return body.response
  return withApiErrors(async () => {
    const result = await getDeploymentService().saveSelection(id, [...new Set(body.value.changeIds)])
    if (!result.ok) return deploymentFailureResponse(id, result)
    return NextResponse.json({ deployment: toDeploymentResource(result.deployment) })
  })
}
