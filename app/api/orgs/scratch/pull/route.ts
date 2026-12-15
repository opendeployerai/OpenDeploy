import { NextResponse } from 'next/server'
import { z } from 'zod'
import { parseJsonBody, withApiErrors } from '@/lib/api/errors'
import { orgLifecycleErrorResponse } from '@/lib/api/org-lifecycle-errors'
import { getOrgLifecycleService } from '@/lib/orgs/service'

export const runtime = 'nodejs'

const PullBody = z.object({
  projectId: z.string().min(1),
  org: z.string().min(1),
  ignoreConflicts: z.boolean().optional(),
})

/**
 * Starts a Scratch_Pull from a scratch org into a Local_Project (R8.4) and
 * returns its running Org_Operation with 202. `ignoreConflicts: true` reruns
 * it with `--ignore-conflicts` after Source_Conflicts (R8.7).
 */
export async function POST(request: Request) {
  const body = await parseJsonBody(request, PullBody)
  if (!body.ok) return body.response
  return withApiErrors(async () => {
    const result = await getOrgLifecycleService().pull(body.value, { kind: 'user' })
    if (!result.ok) return orgLifecycleErrorResponse(result.error)
    return NextResponse.json(result.value, { status: 202 })
  })
}
