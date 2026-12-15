import { NextResponse } from 'next/server'
import { z } from 'zod'

import { parseJsonBody, withApiErrors } from '@/lib/api/errors'
import { devHubViewJson, orgLifecycleErrorResponse } from '@/lib/api/org-lifecycle-errors'
import { getOrgLifecycleService } from '@/lib/orgs/service'

export const runtime = 'nodejs'

const DesignateBody = z.object({
  username: z.string().min(1),
})

/**
 * The Dev Hub view: the designation, its availability with a reconnect plan,
 * and the quota (R4.1) and scratch org list as separate sections.
 */
export async function GET() {
  return withApiErrors(async () => NextResponse.json(devHubViewJson(await getOrgLifecycleService().getDevHub())))
}

/**
 * Designates a Dev_Hub, replacing the previous designation (R3.3). An org that
 * is not a Dev_Hub is 400 `not_dev_hub` and nothing changes (R3.4).
 */
export async function PUT(request: Request) {
  const body = await parseJsonBody(request, DesignateBody)
  if (!body.ok) return body.response
  return withApiErrors(async () => {
    const result = await getOrgLifecycleService().designateDevHub(body.value.username)
    if (!result.ok) return orgLifecycleErrorResponse(result.error)
    return NextResponse.json(devHubViewJson(result.value))
  })
}

/** Clears the designation; Managed_Scratch_Org records stay (R3.6). Returns the new view. */
export async function DELETE() {
  return withApiErrors(async () => {
    const service = getOrgLifecycleService()
    await service.clearDevHub()
    return NextResponse.json(devHubViewJson(await service.getDevHub()))
  })
}
