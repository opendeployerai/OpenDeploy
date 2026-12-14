import { NextResponse } from 'next/server'
import { withApiErrors } from '@/lib/api/errors'
import { localChangesFailureResponse } from '@/lib/api/project-errors'
import { projectNamespace, withComponentNames } from '@/lib/projects/file-options'
import { getLocalChanges } from '@/lib/projects/local-changes'
import { getProjectRegistry } from '@/lib/projects/registry'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

/**
 * The project's Local_Changes against its baseline (R4.1, R4.3, R4.5). Every call recomputes from
 * disk, so `?refresh=1` needs no extra work. With no baseline the body is
 * `{ status: 'no_baseline', message, offerRetrieve: true }` with status 200.
 * Each change carries `namespace` and `displayName`, detected from the project's own namespace (R6.3).
 */
export async function GET(_request: Request, { params }: RouteContext) {
  const { id } = await params
  return withApiErrors(async () => {
    const result = await getLocalChanges(id)
    const failure = localChangesFailureResponse(result)
    if (failure) return failure
    if (result.status !== 'ok') return NextResponse.json(result)
    const project = await getProjectRegistry().get(id)
    const namespace = project ? await projectNamespace(project.root) : null
    return NextResponse.json({ ...result, changes: withComponentNames(result.changes, namespace) })
  })
}
