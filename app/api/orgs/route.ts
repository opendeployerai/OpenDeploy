import { NextResponse } from 'next/server'

import { wantsRefresh, withApiErrors } from '@/lib/api/errors'
import { listOrgsWithStatus } from '@/lib/environments/registry'

export const runtime = 'nodejs'

/** Every org authorized in the Salesforce CLI, with its type, status, and saved Environment (Req 6.1). */
export async function GET(request: Request) {
  return withApiErrors(async () => NextResponse.json(await listOrgsWithStatus({ refresh: wantsRefresh(request) })))
}
