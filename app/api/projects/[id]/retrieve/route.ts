import { NextResponse } from 'next/server'
import { z } from 'zod'

import { parseJsonBody, withApiErrors } from '@/lib/api/errors'
import { retrieveRefusalResponse } from '@/lib/api/project-errors'
import { getProjectRetrieveService, type ProjectRetrieveSelection } from '@/lib/projects/retrieve'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

// Exactly one of changeIds, metadataTypes, or manifest chooses what to retrieve (R3.1).
// The service checks ids, types, and the manifest path in detail.
const RetrieveBody = z
  .object({
    sourceEnvId: z.string().min(1).max(200),
    changeIds: z.array(z.string().max(500)).max(5000).optional(),
    metadataTypes: z.array(z.string().max(200)).max(500).optional(),
    manifest: z.string().max(4096).optional(),
  })
  .refine((body) => [body.changeIds, body.metadataTypes, body.manifest].filter((v) => v !== undefined).length === 1, {
    message: 'Provide exactly one of changeIds, metadataTypes, or manifest.',
  })

/**
 * Starts a Project_Retrieve into the project and responds 202 with `{ job }` (R3.1 to R3.7).
 * The job runs in the background; its result is the project's Retrieve_Snapshot and Local_Changes.
 */
export async function POST(request: Request, { params }: RouteContext) {
  const { id } = await params
  const body = await parseJsonBody(request, RetrieveBody)
  if (!body.ok) return body.response
  const { sourceEnvId, changeIds, metadataTypes, manifest } = body.value
  const selection: ProjectRetrieveSelection =
    changeIds !== undefined
      ? { kind: 'changes', changeIds }
      : metadataTypes !== undefined
        ? { kind: 'types', metadataTypes }
        : { kind: 'manifest', manifestPath: manifest ?? '' }
  return withApiErrors(async () => {
    const result = await getProjectRetrieveService().start({ projectId: id, sourceEnvId, selection })
    if (!result.ok) return retrieveRefusalResponse(result)
    return NextResponse.json({ job: result.job }, { status: 202 })
  })
}
