import { NextResponse } from 'next/server'

import { jsonError, wantsRefresh, withApiErrors } from '@/lib/api/errors'
import { retrieveRefusalResponse } from '@/lib/api/project-errors'
import { getProjectRetrieveService } from '@/lib/projects/retrieve'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

/**
 * The source Environment's Changes for the retrieve picker (R3.1): `?sourceEnvId=` names the
 * Environment; `?refresh=1` skips the cached listing. Responds with the Change_Finder listing.
 */
export async function GET(request: Request, { params }: RouteContext) {
  const { id } = await params
  const sourceEnvId = new URL(request.url).searchParams.get('sourceEnvId')?.trim()
  if (!sourceEnvId) return jsonError(400, 'invalid_query', 'Choose a source environment (sourceEnvId).')
  return withApiErrors(async () => {
    const result = await getProjectRetrieveService().listChanges({
      projectId: id,
      sourceEnvId,
      refresh: wantsRefresh(request),
    })
    if (!result.ok) return retrieveRefusalResponse(result)
    return NextResponse.json(result.listing)
  })
}
