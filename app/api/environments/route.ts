import { NextResponse } from 'next/server'
import { z } from 'zod'

import { routeDetailRead, withDetail } from '@/lib/api/detail'
import { parseJsonBody, registryErrorResponse, withApiErrors } from '@/lib/api/errors'
import { getOrgRegistry, saveEnvironment } from '@/lib/environments/registry'

export const runtime = 'nodejs'

const SaveEnvironmentBody = z.object({
  username: z.string().min(1).max(255),
  // Length and uniqueness rules are checked by the registry so it can explain them (Req 6.3).
  label: z.string().max(1000),
})

/**
 * Saved Environments in pipeline order, each with its availability (Req 6.6,
 * 6.8), and the Org_List's `detail` (org-metadata-cache R2.4). `?refresh=1`
 * reads `sf org list` again; a failed read with a Stored_Copy is 200 with the
 * copy and `detail.refreshError` (R3.8).
 */
export async function GET(request: Request) {
  const read = routeDetailRead(request)
  return withApiErrors(async () => {
    const environments = await getOrgRegistry().listEnvironments(read)
    return NextResponse.json(withDetail({ environments }, read.detail.meta('org_list')))
  })
}

/** Saves an Authorized_Org as an Environment at the end of the pipeline (Req 6.2, 6.3). */
export async function POST(request: Request) {
  const body = await parseJsonBody(request, SaveEnvironmentBody)
  if (!body.ok) return body.response
  return withApiErrors(async () => {
    const result = await saveEnvironment(body.value)
    if (!result.ok) return registryErrorResponse(result.error)
    return NextResponse.json({ environment: result.value }, { status: 201 })
  })
}
