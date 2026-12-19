import { NextResponse } from 'next/server'
import { routeDetailRead } from '@/lib/api/detail'
import { withApiErrors } from '@/lib/api/errors'
import { listOrgsWithStatus } from '@/lib/environments/registry'

export const runtime = 'nodejs'

/**
 * Every org authorized in the Salesforce CLI, with its type, status, and saved
 * Environment (Req 6.1), and the Org_List's `detail` (org-metadata-cache R2.4).
 * `?refresh=1` reads `sf org list` again; a failed read with a Stored_Copy is
 * 200 with the copy and `detail.refreshError` (R3.8).
 */
export async function GET(request: Request) {
  return withApiErrors(async () => NextResponse.json(await listOrgsWithStatus(routeDetailRead(request))))
}
