import { NextResponse } from 'next/server'
import { z } from 'zod'

import { parseJsonBody, registryErrorResponse, wantsRefresh, withApiErrors } from '@/lib/api/errors'
import { getOrgRegistry, saveEnvironment } from '@/lib/environments/registry'

export const runtime = 'nodejs'

const SaveEnvironmentBody = z.object({
  username: z.string().min(1).max(255),
  // Length and uniqueness rules are checked by the registry so it can explain them (Req 6.3).
  label: z.string().max(1000),
})

/** Saved Environments in pipeline order, each with its availability (Req 6.6, 6.8). */
export async function GET(request: Request) {
  return withApiErrors(async () =>
    NextResponse.json({ environments: await getOrgRegistry().listEnvironments({ refresh: wantsRefresh(request) }) }),
  )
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
