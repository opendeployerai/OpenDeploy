import { NextResponse } from 'next/server'

import { trackerErrorResponse, withTrackedEnvironment } from '@/lib/api/tracking-errors'
import { getOrgTracker } from '@/lib/org-history/service'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

/**
 * Deletes the Environment's History_Branch, Sync_Point, tracked components,
 * and Sync records (R9.8). The screen asks for confirmation first. Refused
 * with 409 while a Sync is running. Also allowed for a removed Environment.
 */
export async function DELETE(_request: Request, { params }: RouteContext) {
  const { id } = await params
  return withTrackedEnvironment(id, { active: false }, async (env) => {
    const result = await getOrgTracker().deleteHistory(env.id)
    if (!result.ok) return trackerErrorResponse(result.error)
    return NextResponse.json({ deleted: true })
  })
}
