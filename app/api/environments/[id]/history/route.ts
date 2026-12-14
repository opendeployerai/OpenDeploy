import { NextResponse } from 'next/server'

import { changeIdQuery, withTrackedEnvironment } from '@/lib/api/tracking-errors'
import { isTracked } from '@/lib/org-history/selection'
import { getOrgTracker } from '@/lib/org-history/service'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

/**
 * The History_Branch commits that changed one component, newest first, with
 * commit time, Audit_Entry users, and changed files (R12.1):
 * `{ changeId, tracked, versions }`. `tracked` is false when tracking is off
 * or the component is outside the Tracking_Selection, so the screen can offer
 * to track it (R12.4).
 */
export async function GET(request: Request, { params }: RouteContext) {
  const { id } = await params
  const changeId = changeIdQuery(request)
  if (!changeId.ok) return changeId.response
  return withTrackedEnvironment(id, { active: false }, async (env) => {
    const tracker = getOrgTracker()
    const [status, versions] = await Promise.all([tracker.getStatus(env.id), tracker.history(env.id, changeId.value)])
    const tracked = status.enabled && isTracked(status.selection, changeId.value)
    return NextResponse.json({ changeId: changeId.value, tracked, versions })
  })
}
