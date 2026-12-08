import { NextResponse } from 'next/server'
import { z } from 'zod'

import { parseJsonBody } from '@/lib/api/errors'
import { vcFailureResponse, withGitProject } from '@/lib/api/git-errors'
import { getVersionControlService } from '@/lib/git/vc-mode'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

const IdentityBody = z.object({ name: z.string().max(500), email: z.string().max(500) })

/** The effective Git_Identity; `identitySet` is false when either value is missing (R24.1, R24.2). */
export async function GET(_request: Request, { params }: RouteContext) {
  const { id } = await params
  return withGitProject(id, null, async (project) => {
    const identity = await getVersionControlService().readIdentity(project.id)
    if (!identity.ok) return vcFailureResponse(identity)
    return NextResponse.json({
      name: identity.name,
      email: identity.email,
      identitySet: identity.name !== null && identity.email !== null,
    })
  })
}

/**
 * Sets the identity in the project's local Git config only (R24.3, R24.4). An empty name or an
 * email without exactly one `@` is a 400 naming the rule (R24.5). The service holds the
 * Project_Lock itself.
 */
export async function POST(request: Request, { params }: RouteContext) {
  const { id } = await params
  const body = await parseJsonBody(request, IdentityBody)
  if (!body.ok) return body.response
  return withGitProject(id, null, async (project) => {
    const result = await getVersionControlService().setIdentity(project.id, body.value.name, body.value.email)
    if (!result.ok) return vcFailureResponse(result)
    return NextResponse.json({ identitySet: true })
  })
}
