import { NextResponse } from 'next/server'

import { jsonError, withApiErrors } from '@/lib/api/errors'
import { getProjectRegistry } from '@/lib/projects/registry'
import { readSfdxProject } from '@/lib/projects/sfdx-project'
import { getStorage } from '@/lib/storage'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

const NOT_FOUND = 'The project was not found.'

/**
 * Project detail: the project with its availability, its Package_Directories (when the folder is
 * available), and the last retrieve, or null when there is no Retrieve_Snapshot (R1.6, R1.7, R4.3).
 */
export async function GET(_request: Request, { params }: RouteContext) {
  const { id } = await params
  return withApiErrors(async () => {
    const registry = getProjectRegistry()
    const project = await registry.get(id)
    if (!project) return jsonError(404, 'not_found', NOT_FOUND)

    const availability = await registry.availability(project)
    let packageDirectories: { path: string; default: boolean }[] = []
    if (availability.available) {
      const parsed = await readSfdxProject(project.root)
      if (parsed.ok) packageDirectories = parsed.project.packageDirectories.map((d) => ({ path: d.path, default: d.default }))
    }
    const snapshot = await getStorage().retrieveSnapshots.get(project.id)
    return NextResponse.json({
      project: { ...project, availability },
      packageDirectories,
      lastRetrieve: snapshot
        ? {
            sourceEnvId: snapshot.sourceEnvId,
            sourceLabel: snapshot.sourceLabel,
            componentIds: snapshot.componentIds,
            fileCount: snapshot.files.length,
            finishedAt: snapshot.finishedAt,
          }
        : null,
    })
  })
}

/** Removes the registration only; files on disk are never touched (R1.8). */
export async function DELETE(_request: Request, { params }: RouteContext) {
  const { id } = await params
  return withApiErrors(async () => {
    const registry = getProjectRegistry()
    if (!(await registry.get(id))) return jsonError(404, 'not_found', NOT_FOUND)
    await registry.remove(id)
    return NextResponse.json({ removed: true })
  })
}
