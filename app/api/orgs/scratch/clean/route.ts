import { NextResponse } from 'next/server'
import { withApiErrors } from '@/lib/api/errors'
import { orgLifecycleErrorResponse } from '@/lib/api/org-lifecycle-errors'
import { getOrgLifecycleService } from '@/lib/orgs/service'

export const runtime = 'nodejs'

/**
 * Runs `sf org list --clean --no-prompt` (R7.8) and returns the scratch orgs
 * whose authorizations went away with the Environments removed for them (R7.9).
 */
export async function POST() {
  return withApiErrors(async () => {
    const result = await getOrgLifecycleService().cleanExpired()
    if (!result.ok) return orgLifecycleErrorResponse(result.error)
    return NextResponse.json(result.value)
  })
}
