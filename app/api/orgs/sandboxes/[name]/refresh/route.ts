import { NextResponse } from 'next/server'
import { z } from 'zod'

import { jsonError, parseJsonBody, withApiErrors } from '@/lib/api/errors'
import { orgLifecycleErrorResponse } from '@/lib/api/org-lifecycle-errors'
import { getOrgLifecycleService } from '@/lib/orgs/service'
import { redact } from '@/lib/salesforce/redact'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ name: string }>
}

const RefreshBody = z.object({
  productionOrg: z.string().min(1),
  typedName: z.string(),
})

/**
 * Starts a sandbox refresh and returns its `sandbox_refresh` Org_Operation
 * with 202 (R11.2). `typedName` must equal the Sandbox_Name exactly, or the
 * response is 400 `confirmation_mismatch` and nothing runs (R11.1, R11.9).
 */
export async function POST(request: Request, { params }: RouteContext) {
  const { name } = await params
  if (!name || name.trim() === '') return jsonError(400, 'invalid_query', 'Choose a sandbox to refresh.')
  const body = await parseJsonBody(request, RefreshBody)
  if (!body.ok) return body.response
  return withApiErrors(async () => {
    const result = await getOrgLifecycleService().refreshSandbox({ ...body.value, name })
    if (!result.ok) return orgLifecycleErrorResponse(result.error)
    return NextResponse.json(redact(result.value), { status: 202 })
  })
}
