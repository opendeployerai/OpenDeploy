import { NextResponse } from 'next/server'
import { z } from 'zod'

import { serviceFailureResponse } from '@/lib/api/deployment-errors'
import { jsonError, parseJsonBody, withApiErrors } from '@/lib/api/errors'
import { originsFor } from '@/lib/agent/origins'
import { getConfig } from '@/lib/config'
import { getDeploymentService, type CreateDeploymentInput } from '@/lib/deployments/service'
import { toDeploymentResource } from '@/lib/deployments/view'
import { getStorage } from '@/lib/storage'

export const runtime = 'nodejs'

/**
 * Where the files come from (R6.1): `org` or `project`. A `promotion` source is
 * created by the Promotion_Runner only, so it is parsed to be refused with a
 * clear message instead of a generic body error.
 */
const SourceBody = z.object({
  kind: z.enum(['org', 'project', 'promotion']),
  sourceEnvId: z.string().min(1).max(200).optional(),
  projectId: z.string().min(1).max(200).optional(),
})

const CreateDeploymentBody = z.object({
  // Length rules are checked by the service so it can explain them.
  name: z.string().max(1000),
  targetEnvId: z.string().min(1).max(200),
  // The org-to-org shape `{ sourceEnvId }` stays valid; `source` selects any kind.
  sourceEnvId: z.string().min(1).max(200).optional(),
  source: SourceBody.optional(),
})

/** Deployments created in the current org data source mode (Req 5.4, 5.5). Each carries its `source`. */
export async function GET() {
  return withApiErrors(async () => {
    const storage = getStorage()
    const [deployments, approvals] = await Promise.all([
      storage.deployments.list({ mode: getConfig().orgSource }),
      storage.approvals.list(),
    ])
    const origins = await originsFor('deployment', deployments.map((d) => d.id), { storage })
    // `approval` and the derived `awaiting_approval` display status (R7.4); `startedBy` labels agent work (R25.5).
    return NextResponse.json({
      deployments: deployments.map((d) => ({ ...toDeploymentResource(d, approvals), startedBy: origins.get(d.id) ?? null })),
    })
  })
}

/** Creates a draft from an org or a Local_Project to a saved, active Environment (Req 6.1, 6.5, 14.1). */
export async function POST(request: Request) {
  const body = await parseJsonBody(request, CreateDeploymentBody)
  if (!body.ok) return body.response
  const { name, targetEnvId, sourceEnvId, source } = body.value

  let input: CreateDeploymentInput
  if (source === undefined) {
    if (sourceEnvId === undefined) {
      return jsonError(400, 'invalid_body', 'Invalid request body. Give a sourceEnvId or a source.')
    }
    input = { name, targetEnvId, sourceEnvId }
  } else if (source.kind === 'org') {
    const envId = source.sourceEnvId ?? sourceEnvId
    if (envId === undefined) {
      return jsonError(400, 'invalid_body', 'Invalid request body. source.sourceEnvId is required for an org source.')
    }
    input = { name, targetEnvId, sourceEnvId: envId }
  } else if (source.kind === 'project') {
    if (source.projectId === undefined) {
      return jsonError(400, 'invalid_body', 'Invalid request body. source.projectId is required for a project source.')
    }
    input = { name, targetEnvId, source: { kind: 'project', projectId: source.projectId } }
  } else {
    return serviceFailureResponse({
      ok: false,
      reason: 'source_not_supported',
      message: 'A promotion source is created by a promotion run, not by this request.',
    })
  }

  return withApiErrors(async () => {
    const result = await getDeploymentService().create(input)
    if (!result.ok) return serviceFailureResponse(result)
    // Created from the Web_App, so by the Local_User.
    return NextResponse.json({ deployment: { ...toDeploymentResource(result.deployment), startedBy: null } }, { status: 201 })
  })
}
