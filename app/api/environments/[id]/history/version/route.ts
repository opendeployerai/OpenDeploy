import { NextResponse } from 'next/server'

import { jsonError } from '@/lib/api/errors'
import { changeIdQuery, commitQuery, withTrackedEnvironment } from '@/lib/api/tracking-errors'
import { getOrgTracker } from '@/lib/org-history/service'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

/**
 * One component's files at a History_Branch commit, for diffing two versions
 * (R12.2, R12.3): `{ changeId, commit, files: [{ path, content }] }`, sorted by
 * path. 404 when the component is not tracked or has no files at that commit.
 */
export async function GET(request: Request, { params }: RouteContext) {
  const { id } = await params
  const changeId = changeIdQuery(request)
  if (!changeId.ok) return changeId.response
  const commit = commitQuery(request)
  if (!commit.ok) return commit.response
  return withTrackedEnvironment(id, { active: false }, async (env) => {
    const files = await getOrgTracker().readComponent(env.id, changeId.value, commit.value)
    if (!files) {
      return jsonError(404, 'version_not_found', 'This version of the component is not in the tracked history.')
    }
    return NextResponse.json({
      changeId: changeId.value,
      commit: commit.value,
      files: [...files]
        .map(([path, content]) => ({ path, content }))
        .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
    })
  })
}
