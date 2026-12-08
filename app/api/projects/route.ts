import { NextResponse } from 'next/server'
import { z } from 'zod'

import { jsonError, parseJsonBody, withApiErrors } from '@/lib/api/errors'
import { NOT_FOUND_MESSAGE, vcFailureResponse } from '@/lib/api/git-errors'
import { projectRegistryFailureResponse } from '@/lib/api/project-errors'
import { getVersionControlService } from '@/lib/git/vc-mode'
import { getProjectRegistry } from '@/lib/projects/registry'

export const runtime = 'nodejs'

// Label rules (empty, too long, duplicate) are checked by the registry so it can name the broken rule (R1.4).
const CreateProjectBody = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('create'), parentDir: z.string().min(1).max(4096), label: z.string().max(1000) }),
  z.object({ kind: z.literal('register'), root: z.string().min(1).max(4096), label: z.string().max(1000) }),
  z.object({
    kind: z.literal('clone'),
    parentDir: z.string().min(1).max(4096),
    label: z.string().max(1000),
    remoteUrl: z.string().min(1).max(4096),
  }),
])

/** Every Local_Project of the current mode with its availability and Version_Control flag (R1.6, R1.7). */
export async function GET() {
  return withApiErrors(async () => NextResponse.json({ projects: await getProjectRegistry().list() }))
}

/**
 * Creates a new Salesforce DX project (`kind: 'create'`) or registers an existing folder
 * (`kind: 'register'`), or clones a Remote into a new folder and registers it (`kind: 'clone'`).
 * Responds 201 with `{ project }` (R1.1, R1.2, R1.3, R1.4, R1.5, R7.4).
 */
export async function POST(request: Request) {
  const body = await parseJsonBody(request, CreateProjectBody)
  if (!body.ok) return body.response
  return withApiErrors(async () => {
    const registry = getProjectRegistry()
    const input = body.value
    if (input.kind === 'clone') {
      // Clones into a new folder under `parentDir`, registers it, and turns Version_Control on (R7.4).
      const cloned = await getVersionControlService().enable(input)
      if (!cloned.ok) return vcFailureResponse(cloned)
      const project = await registry.get(cloned.projectId)
      if (!project) return jsonError(404, 'not_found', NOT_FOUND_MESSAGE)
      const availability = await registry.availability(project)
      return NextResponse.json({ project: { ...project, availability }, mainBranch: cloned.mainBranch }, { status: 201 })
    }
    const result =
      input.kind === 'create'
        ? await registry.create({ parentDir: input.parentDir, label: input.label })
        : await registry.register({ root: input.root, label: input.label })
    if (!result.ok) return projectRegistryFailureResponse(result)
    const availability = await registry.availability(result.project)
    return NextResponse.json({ project: { ...result.project, availability } }, { status: 201 })
  })
}
