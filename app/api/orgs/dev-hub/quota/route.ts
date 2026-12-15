import { NextResponse } from 'next/server'

import { wantsRefresh, withApiErrors } from '@/lib/api/errors'
import { orgLifecycleErrorResponse } from '@/lib/api/org-lifecycle-errors'
import { getOrgLifecycleService } from '@/lib/orgs/service'

export const runtime = 'nodejs'

/**
 * The Scratch_Org_Quota of the Designated_Dev_Hub (R4.1), from the 60 second
 * cache unless `?refresh=1` asks to read the limits again (R4.4).
 */
export async function GET(request: Request) {
  return withApiErrors(async () => {
    const result = await getOrgLifecycleService().readQuota({ refresh: wantsRefresh(request) })
    if (!result.ok) return orgLifecycleErrorResponse(result.error)
    return NextResponse.json(result.value)
  })
}
