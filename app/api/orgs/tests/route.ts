import { NextResponse } from 'next/server'
import { z } from 'zod'
import { parseJsonBody, withApiErrors } from '@/lib/api/errors'
import { orgLifecycleErrorResponse } from '@/lib/api/org-lifecycle-errors'
import { getOrgLifecycleService, type StartTestsRequest } from '@/lib/orgs/service'

export const runtime = 'nodejs'

// Class names are checked by the service, so a bad one is `invalid_class_name`.
const TestsBody = z.object({
  org: z.string().min(1),
  level: z.literal('RunLocalTests').optional(),
  classNames: z.array(z.string()).optional(),
})

/**
 * Starts a Test_Run in a scratch org or sandbox and returns its `test_run`
 * Org_Operation, with the stored test run id, with 202 (R9.4). The
 * OrgOperationMonitor reads the result.
 */
export async function POST(request: Request) {
  const body = await parseJsonBody(request, TestsBody)
  if (!body.ok) return body.response
  return withApiErrors(async () => {
    const result = await getOrgLifecycleService().startTests(body.value as StartTestsRequest, { kind: 'user' })
    if (!result.ok) return orgLifecycleErrorResponse(result.error)
    return NextResponse.json(result.value, { status: 202 })
  })
}
