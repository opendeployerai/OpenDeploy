import { NextResponse } from 'next/server'
import { z } from 'zod'

import { parseOptionalJsonBody } from '@/lib/api/errors'
import { redactSync, trackerErrorResponse, withTrackedEnvironment } from '@/lib/api/tracking-errors'
import { getOrgTracker } from '@/lib/org-history/service'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

const SyncBody = z.object({
  full: z.boolean().optional(),
})

/**
 * "Sync now" (R10.10), or "Full resync" with `{ full: true }` (R10.11). Waits
 * for the Sync and returns its record: `{ sync }`. A Sync that ran and failed
 * is still a 200 with `sync.status = 'failed'`; a Sync that could not start
 * (tracking off, one already running) is a 409.
 */
export async function POST(request: Request, { params }: RouteContext) {
  const { id } = await params
  const body = await parseOptionalJsonBody(request, SyncBody)
  if (!body.ok) return body.response
  return withTrackedEnvironment(id, { active: true }, async (env) => {
    const result = await getOrgTracker().syncNow(env.id, body.value.full === true ? 'full' : 'manual')
    if (!result.ok) return trackerErrorResponse(result.error)
    return NextResponse.json({ sync: redactSync(result.value) })
  })
}
