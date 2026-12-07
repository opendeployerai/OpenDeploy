import { NextResponse } from 'next/server'

import { wantsRefresh, withApiErrors } from '@/lib/api/errors'
import { listChanges } from '@/lib/changes/finder'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

/**
 * The Changes in a source Environment's org: `{ tracking, changes, fetchedAt, windowDays }`.
 * Reused for 60 seconds unless `?refresh=1` is passed (Req 7.9, 7.10). CLI failures
 * map to 502/503/504 with the redacted CLI message (Req 7.11).
 */
export async function GET(request: Request, { params }: RouteContext) {
  const { id } = await params
  return withApiErrors(async () => NextResponse.json(await listChanges(id, { refresh: wantsRefresh(request) })))
}
