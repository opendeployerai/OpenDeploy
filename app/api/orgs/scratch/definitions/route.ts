import { NextResponse } from 'next/server'
import { jsonError, withApiErrors } from '@/lib/api/errors'
import { findProjectScratchDef } from '@/lib/orgs/definition'
import { getProjectRegistry } from '@/lib/projects/registry'

export const runtime = 'nodejs'

/**
 * The definition file to preselect for a Local_Project (R6.3):
 * `{ path: 'config/project-scratch-def.json' }` when that file exists inside
 * the Project_Root, else `{ path: null }`. The file's contents are checked
 * when the creation is submitted (R6.6, R6.7).
 */
export async function GET(request: Request) {
  return withApiErrors(async () => {
    const projectId = new URL(request.url).searchParams.get('projectId') ?? ''
    const project = projectId ? await getProjectRegistry().get(projectId) : null
    if (!project) return jsonError(404, 'not_found', 'The project is not registered with OpenDeployer.')
    return NextResponse.json({ projectId: project.id, path: await findProjectScratchDef(project.root) })
  })
}
