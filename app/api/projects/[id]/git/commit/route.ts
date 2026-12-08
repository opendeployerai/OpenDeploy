import { NextResponse } from 'next/server'
import { z } from 'zod'

import { jsonError, parseJsonBody } from '@/lib/api/errors'
import { repoErrorResponse, vcFailureResponse, withGitProject } from '@/lib/api/git-errors'
import { commit } from '@/lib/git/repo'
import { getVersionControlService } from '@/lib/git/vc-mode'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

const CommitBody = z.object({ message: z.string().max(10_000) })

/**
 * Commits the staged changes (R10.2). An empty message and nothing staged are 400 (R10.3, R10.4);
 * a missing Git_Identity is a 409 `identity_required` listing the missing fields, and nothing is
 * committed (R24.2).
 */
export async function POST(request: Request, { params }: RouteContext) {
  const { id } = await params
  const body = await parseJsonBody(request, CommitBody)
  if (!body.ok) return body.response
  const { message } = body.value
  return withGitProject(id, 'git.commit', async (project) => {
    if (message.trim() === '') return jsonError(400, 'empty_message', 'A commit message is required.')
    const identity = await getVersionControlService().readIdentity(project.id)
    if (!identity.ok) return vcFailureResponse(identity)
    const missing = [...(identity.name === null ? ['name'] : []), ...(identity.email === null ? ['email'] : [])]
    if (missing.length > 0) {
      return jsonError(
        409,
        'identity_required',
        'Git needs your name and email before committing. Enter them to continue.',
        { missing },
      )
    }
    const result = await commit(project.root, message)
    if (!result.ok) return repoErrorResponse(result.error)
    return NextResponse.json({ commit: result.value }, { status: 201 })
  })
}
