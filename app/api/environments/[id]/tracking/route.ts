import { NextResponse } from 'next/server'
import { z } from 'zod'

import { parseJsonBody } from '@/lib/api/errors'
import { redactStatus, trackerErrorResponse, withTrackedEnvironment } from '@/lib/api/tracking-errors'
import { getOrgTracker } from '@/lib/org-history/service'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

/**
 * The shape of a tracking update. Entry values (supported types, `Type:FullName`
 * ids) and the interval range are checked by the Org_Tracker, which names the
 * rejected entries (R8.5, R10.1).
 */
const TrackingBody = z.object({
  enabled: z.boolean(),
  intervalMinutes: z.number(),
  selection: z.object({
    all: z.boolean(),
    types: z.array(z.string().max(200)).max(1000),
    components: z.array(z.string().max(1000)).max(50_000),
  }),
})

/** The Environment's tracking settings, Sync_Point, and recent Syncs: `{ tracking }` (R8.1, R9.9). */
export async function GET(_request: Request, { params }: RouteContext) {
  const { id } = await params
  return withTrackedEnvironment(id, { active: false }, async (env) => {
    const status = await getOrgTracker().getStatus(env.id)
    return NextResponse.json({ tracking: redactStatus(status) })
  })
}

/**
 * Saves the tracking switch, interval, and Tracking_Selection: `{ tracking }`.
 * Turning tracking on starts the first Sync in the background (R8.1, R9.3).
 */
export async function PUT(request: Request, { params }: RouteContext) {
  const { id } = await params
  const body = await parseJsonBody(request, TrackingBody)
  if (!body.ok) return body.response
  return withTrackedEnvironment(id, { active: true }, async (env) => {
    const result = await getOrgTracker().saveSettings(env.id, body.value)
    if (!result.ok) return trackerErrorResponse(result.error)
    return NextResponse.json({ tracking: redactStatus(result.value) })
  })
}
