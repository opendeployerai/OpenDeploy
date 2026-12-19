import { NextResponse } from 'next/server'
import { z } from 'zod'
import { routeDetailRead, withDetail } from '@/lib/api/detail'
import { jsonError, parseJsonBody, withApiErrors } from '@/lib/api/errors'
import { orgLifecycleErrorJson, orgLifecycleErrorResponse } from '@/lib/api/org-lifecycle-errors'
import { getOrgLifecycleService, type CreateScratchInput, type DeleteOutcome } from '@/lib/orgs/service'
import { redactText } from '@/lib/salesforce/redact'

export const runtime = 'nodejs'

// Alias, duration, and label are checked by the service, so a bad value is its
// `invalid_alias`, `invalid_duration`, or `invalid_label` with the rule broken.
const CreateBody = z.object({
  alias: z.string(),
  definition: z
    .discriminatedUnion('kind', [
      z.object({ kind: z.literal('default') }),
      z.object({ kind: z.literal('project'), projectId: z.string().min(1), path: z.string().min(1) }),
    ])
    .optional(),
  durationDays: z.number().nullish(),
  saveAsEnvironment: z.object({ label: z.string() }).nullish(),
  pushProjectId: z.string().min(1).nullish(),
})

const DeleteBody = z.object({
  targets: z.array(z.string().min(1)).min(1),
})

/**
 * The Designated_Dev_Hub's `ActiveScratchOrg` records joined with `sf org list`
 * (R5.1), with the Scratch_Org_List's `detail` (org-metadata-cache R2.4).
 * `?refresh=1` reads them again (R3.6); a failed read with a Stored_Copy is
 * 200 with the copy and `detail.refreshError` (R3.8). Without an available Dev
 * Hub this is 409 `devhub_missing` or `devhub_unavailable` with a reconnect plan.
 */
export async function GET(request: Request) {
  const read = routeDetailRead(request)
  return withApiErrors(async () => {
    const view = await getOrgLifecycleService().getDevHub(read)
    if (!view.designation) {
      return jsonError(409, 'devhub_missing', 'Choose a Dev Hub on the Orgs screen before working with scratch orgs.')
    }
    if (view.availability && !view.availability.available) {
      return jsonError(409, 'devhub_unavailable', redactText(view.availability.message), {
        reconnect: view.reconnect,
      })
    }
    if (!view.scratchOrgs) {
      return jsonError(409, 'devhub_unavailable', 'The Dev Hub is not available.', { reconnect: view.reconnect })
    }
    if (!view.scratchOrgs.ok) return orgLifecycleErrorResponse(view.scratchOrgs.error)
    return NextResponse.json(
      withDetail(
        { devHub: view.designation.username, scratchOrgs: view.scratchOrgs.value },
        read.detail.meta('scratch_org_list'),
      ),
    )
  })
}

/**
 * Starts a scratch org creation and returns its `scratch_create` Org_Operation
 * with 202 (R6.10). The OrgOperationMonitor finishes it.
 */
export async function POST(request: Request) {
  const body = await parseJsonBody(request, CreateBody)
  if (!body.ok) return body.response
  return withApiErrors(async () => {
    const result = await getOrgLifecycleService().createScratchOrg(body.value as CreateScratchInput, { kind: 'user' })
    if (!result.ok) return orgLifecycleErrorResponse(result.error)
    return NextResponse.json(result.value, { status: 202 })
  })
}

function outcomeJson(outcome: DeleteOutcome) {
  if (outcome.ok) return outcome
  return { ...outcome, error: orgLifecycleErrorJson(outcome.error) }
}

/**
 * Deletes each listed Scratch_Org separately (R7.2, R7.3) and returns one
 * outcome per target (R7.4). A failed target does not fail the request.
 */
export async function DELETE(request: Request) {
  const body = await parseJsonBody(request, DeleteBody)
  if (!body.ok) return body.response
  return withApiErrors(async () => {
    const result = await getOrgLifecycleService().deleteScratchOrgs(body.value.targets, { kind: 'user' })
    if (!result.ok) return orgLifecycleErrorResponse(result.error)
    return NextResponse.json({ outcomes: result.value.map(outcomeJson) })
  })
}
