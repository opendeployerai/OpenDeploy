import { NextResponse } from 'next/server'

import { repoErrorResponse, withGitProject } from '@/lib/api/git-errors'
import { listBranches, listRemotes, readStatus } from '@/lib/git/repo'
import { getVersionControlService } from '@/lib/git/vc-mode'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

/**
 * The Git panel's data: current branch, branches with upstreams, Working_Tree_Status, Remotes, and
 * whether a Git_Identity is set (R9.1, R9.2, R9.4, R9.5, R11.6). Every call re-queries Git, so
 * `?refresh=1` needs no extra work.
 */
export async function GET(_request: Request, { params }: RouteContext) {
  const { id } = await params
  return withGitProject(id, null, async (project) => {
    const [branches, status, remotes, identity] = await Promise.all([
      listBranches(project.root),
      readStatus(project.root),
      listRemotes(project.root),
      getVersionControlService().readIdentity(project.id),
    ])
    if (!branches.ok) return repoErrorResponse(branches.error)
    if (!status.ok) return repoErrorResponse(status.error)
    if (!remotes.ok) return repoErrorResponse(remotes.error)
    return NextResponse.json({
      currentBranch: status.value.currentBranch,
      branches: branches.value,
      status: status.value,
      remotes: remotes.value,
      hasRemote: remotes.value.length > 0,
      identitySet: identity.ok && identity.name !== null && identity.email !== null,
    })
  })
}
