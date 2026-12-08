import { NextResponse } from 'next/server'
import { z } from 'zod'

import { parseOptionalJsonBody } from '@/lib/api/errors'
import { repoErrorResponse, withGitProject } from '@/lib/api/git-errors'
import { fetch as gitFetch, listRemotes } from '@/lib/git/repo'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

// `remote` defaults to the first configured Remote, preferring `origin`.
const FetchBody = z.object({ remote: z.string().min(1).max(255).optional() })

/** Fetches a Remote and reports the updated refs. No Remote configured is a 409 (R11.1, R11.6). */
export async function POST(request: Request, { params }: RouteContext) {
  const { id } = await params
  const body = await parseOptionalJsonBody(request, FetchBody)
  if (!body.ok) return body.response
  return withGitProject(id, 'git.fetch', async (project) => {
    let remote = body.value.remote
    if (remote === undefined) {
      const remotes = await listRemotes(project.root)
      if (!remotes.ok) return repoErrorResponse(remotes.error)
      remote = (remotes.value.find((r) => r.name === 'origin') ?? remotes.value[0])?.name
      if (remote === undefined) return repoErrorResponse({ kind: 'no_remote', message: 'No Remote is configured.' })
    }
    const result = await gitFetch(project.root, remote)
    if (!result.ok) return repoErrorResponse(result.error)
    return NextResponse.json(result.value)
  })
}
