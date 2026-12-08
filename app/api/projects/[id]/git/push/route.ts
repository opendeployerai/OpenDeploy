import { NextResponse } from 'next/server'
import { z } from 'zod'

import { parseOptionalJsonBody } from '@/lib/api/errors'
import { repoErrorResponse, withGitProject } from '@/lib/api/git-errors'
import { push } from '@/lib/git/repo'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

const PushBody = z.object({
  setUpstream: z.object({ remote: z.string().min(1).max(255) }).optional(),
})

/**
 * Pushes the current branch to its upstream, never forcing (R11.3). When the branch has no upstream,
 * the caller confirms one with `setUpstream: { remote }`.
 */
export async function POST(request: Request, { params }: RouteContext) {
  const { id } = await params
  const body = await parseOptionalJsonBody(request, PushBody)
  if (!body.ok) return body.response
  return withGitProject(id, 'git.push', async (project) => {
    const result = await push(project.root, body.value.setUpstream ? { setUpstream: body.value.setUpstream } : {})
    if (!result.ok) return repoErrorResponse(result.error)
    return NextResponse.json(result.value)
  })
}
