import { NextResponse } from 'next/server'
import { z } from 'zod'

import { parseJsonBody } from '@/lib/api/errors'
import { repoErrorResponse, withGitProject } from '@/lib/api/git-errors'
import { createBranch, switchBranch } from '@/lib/git/repo'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

const BranchBody = z.object({ op: z.enum(['create', 'switch']), name: z.string().min(1).max(255) })

/**
 * Creates a branch from the current one and switches to it (R10.5), or switches to an existing
 * branch (R10.6). A switch blocked by uncommitted changes is a 409 `dirty_tree` and nothing is
 * discarded (R10.7).
 */
export async function POST(request: Request, { params }: RouteContext) {
  const { id } = await params
  const body = await parseJsonBody(request, BranchBody)
  if (!body.ok) return body.response
  const { op, name } = body.value
  return withGitProject(id, `git.branch.${op}`, async (project) => {
    const result = op === 'create' ? await createBranch(project.root, name) : await switchBranch(project.root, name)
    if (!result.ok) return repoErrorResponse(result.error)
    return NextResponse.json({ op, branch: name }, { status: op === 'create' ? 201 : 200 })
  })
}
