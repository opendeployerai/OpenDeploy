import { NextResponse } from 'next/server'
import { routeDetailRead, withDetail } from '@/lib/api/detail'
import { withApiErrors } from '@/lib/api/errors'
import { orgLifecycleErrorResponse } from '@/lib/api/org-lifecycle-errors'
import { getOrgLifecycleService } from '@/lib/orgs/service'

export const runtime = 'nodejs'

/**
 * The Scratch_Org_Quota of the Designated_Dev_Hub (R4.1) with its `detail`
 * (org-metadata-cache R2.4), from the stored Dev_Hub_Quota unless
 * `?refresh=1` asks to read the limits again (R4.4, R3.6). A failed read with
 * a Stored_Copy is 200 with the copy and `detail.refreshError` (R3.8).
 */
export async function GET(request: Request) {
  const read = routeDetailRead(request)
  return withApiErrors(async () => {
    const result = await getOrgLifecycleService().readQuota(read)
    if (!result.ok) return orgLifecycleErrorResponse(result.error)
    return NextResponse.json(withDetail(result.value, read.detail.meta('dev_hub_quota')))
  })
}
