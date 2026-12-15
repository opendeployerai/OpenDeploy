import { NextResponse } from 'next/server'

import { jsonError, withApiErrors } from '@/lib/api/errors'
import { orgLifecycleErrorResponse } from '@/lib/api/org-lifecycle-errors'
import { getOrgLifecycleService } from '@/lib/orgs/service'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ username: string }>
}

/**
 * Runs `sf org open` for an authorized org, so the CLI opens it in the default
 * browser (R5.6). The response never carries the org's login URL (R5.7).
 */
export async function POST(_request: Request, { params }: RouteContext) {
  const { username } = await params
  if (!username || username.trim() === '') return jsonError(400, 'invalid_query', 'Choose an authorized org to open.')
  return withApiErrors(async () => {
    const result = await getOrgLifecycleService().openOrg(username)
    if (!result.ok) return orgLifecycleErrorResponse(result.error)
    return NextResponse.json({ opened: true })
  })
}
