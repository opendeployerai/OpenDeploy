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

const DeleteBody = z.object({
  productionOrg: z.string().min(1),
  typedName: z.string(),
})

/**
 * Starts a sandbox deletion and returns its `sandbox_delete` Org_Operation
 * with 202 (R11.6). `typedName` must equal the Sandbox_Name exactly (R11.5,
 * R11.9). A sandbox that is not authorized in the Salesforce_CLI is 409
 * `sandbox_not_authorized` with a reconnect plan (R11.7).
 */
export async function DELETE(request: Request, { params }: RouteContext) {
  const { name } = await params
  if (!name || name.trim() === '') return jsonError(400, 'invalid_query', 'Choose a sandbox to delete.')
  const body = await parseJsonBody(request, DeleteBody)
  if (!body.ok) return body.response
  return withApiErrors(async () => {
    const result = await getOrgLifecycleService().deleteSandbox({ ...body.value, name })
    if (!result.ok) return orgLifecycleErrorResponse(result.error)
    return NextResponse.json(redact(result.value), { status: 202 })
  })
}
