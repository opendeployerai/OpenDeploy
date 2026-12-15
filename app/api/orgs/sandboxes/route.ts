import { NextResponse } from 'next/server'
import { z } from 'zod'

import { jsonError, parseJsonBody, withApiErrors } from '@/lib/api/errors'
import { orgLifecycleErrorResponse } from '@/lib/api/org-lifecycle-errors'
import { getOrgLifecycleService, type CreateSandboxInput } from '@/lib/orgs/service'
import { redact } from '@/lib/salesforce/redact'

export const runtime = 'nodejs'

// Name, license type, description, alias, and label are checked by the
// service, so a bad value is its `invalid_*` code with the rule broken.
const CreateBody = z.object({
  productionOrg: z.string().min(1),
  name: z.string(),
  licenseType: z.string(),
  description: z.string().nullish(),
  alias: z.string().nullish(),
  sourceSandboxName: z.string().nullish(),
  saveAsEnvironment: z.object({ label: z.string() }).nullish(),
  confirmed: z.boolean().optional(),
})

/**
 * The Sandboxes of a connected Production_Org (`?productionOrg=`), each with
 * its latest SandboxProcess status and copy progress (R10.1, R10.2).
 */
export async function GET(request: Request) {
  const productionOrg = new URL(request.url).searchParams.get('productionOrg')?.trim()
  if (!productionOrg) return jsonError(400, 'invalid_query', 'Choose a production org to list its sandboxes.')
  return withApiErrors(async () => {
    const result = await getOrgLifecycleService().listSandboxes(productionOrg)
    if (!result.ok) return orgLifecycleErrorResponse(result.error)
    return NextResponse.json({ productionOrg, sandboxes: result.value })
  })
}

/**
 * Starts a sandbox creation and returns its `sandbox_create` Org_Operation
 * with 202 (R10.6). The body must carry `confirmed: true` (R10.5); the
 * OrgOperationMonitor follows the copy and resumes it.
 */
export async function POST(request: Request) {
  const body = await parseJsonBody(request, CreateBody)
  if (!body.ok) return body.response
  return withApiErrors(async () => {
    const input = { ...body.value, confirmed: body.value.confirmed === true } as CreateSandboxInput
    const result = await getOrgLifecycleService().createSandbox(input)
    if (!result.ok) return orgLifecycleErrorResponse(result.error)
    return NextResponse.json(redact(result.value), { status: 202 })
  })
}
