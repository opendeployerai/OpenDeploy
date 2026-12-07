import { NextResponse } from 'next/server'
import { z } from 'zod'

import { serviceFailureResponse } from '@/lib/api/deployment-errors'
import { parseJsonBody, withApiErrors } from '@/lib/api/errors'
import { getConfig } from '@/lib/config'
import { getDeploymentService } from '@/lib/deployments/service'
import { toDeploymentResource } from '@/lib/deployments/view'
import { getStorage } from '@/lib/storage'

export const runtime = 'nodejs'

const CreateDeploymentBody = z.object({
  // Length rules are checked by the service so it can explain them.
  name: z.string().max(1000),
  sourceEnvId: z.string().min(1).max(200),
  targetEnvId: z.string().min(1).max(200),
})

/** Deployments created in the current org data source mode (Req 5.4, 5.5). */
export async function GET() {
  return withApiErrors(async () => {
    const deployments = await getStorage().deployments.list({ mode: getConfig().orgSource })
    return NextResponse.json({ deployments: deployments.map(toDeploymentResource) })
  })
}

/** Creates a draft between two saved, active Environments (Req 6.5, 14.1). */
export async function POST(request: Request) {
  const body = await parseJsonBody(request, CreateDeploymentBody)
  if (!body.ok) return body.response
  return withApiErrors(async () => {
    const result = await getDeploymentService().create(body.value)
    if (!result.ok) return serviceFailureResponse(result)
    return NextResponse.json({ deployment: toDeploymentResource(result.deployment) }, { status: 201 })
  })
}
