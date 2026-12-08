import { NextResponse } from 'next/server'
import { z } from 'zod'

import { parseJsonBody } from '@/lib/api/errors'
import { withGitProject } from '@/lib/api/git-errors'
import { pipelineFailureResponse } from '@/lib/api/pipeline-errors'
import { getStoryService } from '@/lib/pipeline/stories'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string; sid: string }>
}

const CommitBody = z.discriminatedUnion('source', [
  z.object({
    source: z.literal('local'),
    componentIds: z.array(z.string().min(1)).max(10_000),
    message: z.string().max(10_000),
  }),
  z.object({
    source: z.literal('org'),
    sourceEnvId: z.string().min(1),
    changeIds: z.array(z.string().min(1)).max(10_000),
    message: z.string().max(10_000),
  }),
])

/**
 * Commits the selected components to the story's Feature_Branch (R19.5-R19.10). The service holds the
 * Project_Lock, so a busy project is a 409 `project_busy`. Success is 201 with the commit and push outcome.
 */
export async function POST(request: Request, { params }: RouteContext) {
  const { id, sid } = await params
  const body = await parseJsonBody(request, CommitBody)
  if (!body.ok) return body.response
  const input = body.value
  return withGitProject(id, null, async (project) => {
    const stories = getStoryService()
    const result =
      input.source === 'local'
        ? await stories.commitLocal({ projectId: project.id, storyId: sid, componentIds: input.componentIds, message: input.message })
        : await stories.commitFromOrg({
            projectId: project.id,
            storyId: sid,
            sourceEnvId: input.sourceEnvId,
            changeIds: input.changeIds,
            message: input.message,
          })
    if (!result.ok) return pipelineFailureResponse(result)
    return NextResponse.json(
      { story: result.story, committed: result.committed, sha: result.sha, branch: result.branch, push: result.push },
      { status: 201 },
    )
  })
}
