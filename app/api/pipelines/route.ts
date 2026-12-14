import { NextResponse } from 'next/server'

import { withApiErrors } from '@/lib/api/errors'
import { getProjectRegistry } from '@/lib/projects/registry'
import { getStorage } from '@/lib/storage'

export const runtime = 'nodejs'

/** One entry of the Pipeline view's selector. */
export type PipelineListItem = {
  projectId: string
  label: string
  pipelineId: string
  mainBranch: string
  stageCount: number
}

/**
 * The Local_Projects of the current mode that have a saved Pipeline, oldest
 * project first, for the pipeline selector (pipeline-project-ux R1.11).
 */
export async function GET() {
  return withApiErrors(async () => {
    const projects = await getProjectRegistry().list()
    const storage = getStorage()
    const found = await Promise.all(
      projects.map(async (project): Promise<PipelineListItem | null> => {
        const pipeline = await storage.pipelines.get(project.id)
        if (!pipeline) return null
        return {
          projectId: project.id,
          label: project.label,
          pipelineId: pipeline.id,
          mainBranch: pipeline.mainBranch,
          stageCount: pipeline.stages.length,
        }
      }),
    )
    return NextResponse.json({ pipelines: found.filter((item): item is PipelineListItem => item !== null) })
  })
}
