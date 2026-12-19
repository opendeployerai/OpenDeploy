import { NextResponse } from 'next/server'
import { routeDetailRead } from '@/lib/api/detail'
import { withApiErrors } from '@/lib/api/errors'
import { listChanges } from '@/lib/changes/finder'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

/**
 * The Changes in a source Environment's org: `{ tracking, changes, fetchedAt, windowDays, detail }`.
 * Read through the stored `change_listing` Org_Detail; `?refresh=1` reads the org
 * again (Req 7.9; org-metadata-cache R2.1, R2.2, R3.6). A failed read with a
 * Stored_Copy is 200 with the copy and `detail.refreshError` (R3.8). Without a
 * copy, CLI failures map to 502/503/504 with the redacted CLI message (Req 7.11).
 */
export async function GET(request: Request, { params }: RouteContext) {
  const { id } = await params
  return withApiErrors(async () => NextResponse.json(await listChanges(id, routeDetailRead(request))))
}
