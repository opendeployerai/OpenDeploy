import { NextResponse } from 'next/server'

import { repoErrorResponse, withGitProject } from '@/lib/api/git-errors'
import { pull } from '@/lib/git/repo'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

/**
 * Pulls the current branch fast-forward only (R11.2). A diverged branch is a 409 `non_fast_forward`;
 * a conflict is a 409 `conflict` listing the files, which OpenDeployer does not resolve (R11.5).
 */
export async function POST(_request: Request, { params }: RouteContext) {
  const { id } = await params
  return withGitProject(id, 'git.pull', async (project) => {
    const result = await pull(project.root)
    if (!result.ok) return repoErrorResponse(result.error)
    return NextResponse.json(result.value)
  })
}
