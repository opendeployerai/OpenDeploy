import { NextResponse } from 'next/server'
import { z } from 'zod'

import { jsonError, parseJsonBody, withApiErrors } from '@/lib/api/errors'
import { NOT_FOUND_MESSAGE, vcFailureResponse } from '@/lib/api/git-errors'
import { getVersionControlService } from '@/lib/git/vc-mode'
import { getProjectRegistry } from '@/lib/projects/registry'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

const Identity = z.object({ name: z.string().max(500), email: z.string().max(500) })

const VcBody = z.discriminatedUnion('kind', [
  // `identity` answers the identity prompt when the first commit needs one (R24.2).
  z.object({ kind: z.literal('init'), identity: Identity.optional() }),
  z.object({ kind: z.literal('adopt') }),
  z.object({ kind: z.literal('off') }),
])

/**
 * Turns Version_Control on (`init` or `adopt`) or off (`off`) for one project (R7.1, R7.2, R7.3,
 * R7.5, R7.7). The service holds the Project_Lock itself, so a busy project is a 409.
 */
export async function POST(request: Request, { params }: RouteContext) {
  const { id } = await params
  const body = await parseJsonBody(request, VcBody)
  if (!body.ok) return body.response
  return withApiErrors(async () => {
    const registry = getProjectRegistry()
    const service = getVersionControlService()
    const input = body.value
    if (!(await registry.get(id))) return jsonError(404, 'not_found', NOT_FOUND_MESSAGE)

    let mainBranch: string | null = null
    if (input.kind === 'off') {
      const off = await service.disable(id)
      if (!off.ok) return vcFailureResponse(off)
    } else {
      const on =
        input.kind === 'init'
          ? await service.enable({ kind: 'init', projectId: id, identity: input.identity })
          : await service.enable({ kind: 'adopt', projectId: id })
      if (!on.ok) return vcFailureResponse(on)
      mainBranch = on.mainBranch
    }
    const project = await registry.get(id)
    if (!project) return jsonError(404, 'not_found', NOT_FOUND_MESSAGE)
    return NextResponse.json({ project: { ...project, availability: await registry.availability(project) }, mainBranch })
  })
}
