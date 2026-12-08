import { NextResponse } from 'next/server'
import { z } from 'zod'

import { parseJsonBody } from '@/lib/api/errors'
import { withGitProject } from '@/lib/api/git-errors'
import { pipelineFailureResponse } from '@/lib/api/pipeline-errors'
import { getStoryService } from '@/lib/pipeline/stories'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

const CreateBody = z.object({ title: z.string().max(10_000), startStageId: z.string().min(1).optional() })

/** The project's User_Stories with their change lists (R17.2, R23). */
export async function GET(_request: Request, { params }: RouteContext) {
  const { id } = await params
  return withGitProject(id, null, async (project) => {
    return NextResponse.json({ stories: await getStoryService().list(project.id) })
  })
}

/** Creates a story and its Feature_Branch (R19.1-R19.4). The service takes the Project_Lock itself. */
export async function POST(request: Request, { params }: RouteContext) {
  const { id } = await params
  const body = await parseJsonBody(request, CreateBody)
  if (!body.ok) return body.response
  return withGitProject(id, null, async (project) => {
    const result = await getStoryService().create({ projectId: project.id, ...body.value })
    if (!result.ok) return pipelineFailureResponse(result)
    return NextResponse.json({ story: result.story }, { status: 201 })
  })
}
