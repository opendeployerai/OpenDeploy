import { NextResponse } from 'next/server'

import { withApiErrors } from '@/lib/api/errors'
import { localChangesFailureResponse } from '@/lib/api/project-errors'
import { getLocalChanges } from '@/lib/projects/local-changes'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

/**
 * The project's Local_Changes against its baseline (R4.1, R4.3, R4.5). Every call recomputes from
 * disk, so `?refresh=1` needs no extra work. With no baseline the body is
 * `{ status: 'no_baseline', message, offerRetrieve: true }` with status 200.
 */
export async function GET(_request: Request, { params }: RouteContext) {
  const { id } = await params
  return withApiErrors(async () => {
    const result = await getLocalChanges(id)
    return localChangesFailureResponse(result) ?? NextResponse.json(result)
  })
}
