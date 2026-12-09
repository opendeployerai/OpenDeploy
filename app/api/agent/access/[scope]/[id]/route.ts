import { NextResponse } from 'next/server'
import { z } from 'zod'

import { scopeIds } from '@/lib/agent/api'
import { jsonError, parseJsonBody, withApiErrors } from '@/lib/api/errors'
import { getStorage } from '@/lib/storage'
import { LEVEL_ORDER } from '@/mcp/access/levels'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ scope: string; id: string }>
}

const LevelBody = z.object({
  level: z.enum(LEVEL_ORDER),
})

/**
 * Sets the Agent_Access_Level of one Environment or Local_Project of the
 * current mode (R6.4, R24.3). The MCP_Server reads it on the next tool call
 * (R6.3). An unknown scope or id gives 404.
 */
export async function PUT(request: Request, { params }: RouteContext) {
  const { scope, id } = await params
  const body = await parseJsonBody(request, LevelBody)
  if (!body.ok) return body.response
  return withApiErrors(async () => {
    if (scope !== 'environment' && scope !== 'project') {
      return jsonError(404, 'not_found', 'The access scope must be environment or project.')
    }
    const storage = getStorage()
    const ids = await scopeIds(storage)
    const known = scope === 'environment' ? ids.environments : ids.projects
    if (!known.includes(id)) {
      return jsonError(404, 'not_found', scope === 'environment' ? 'No such Environment.' : 'No such Local_Project.')
    }
    await storage.accessLevels.set(scope, id, body.value.level)
    return NextResponse.json({ scope, id, level: body.value.level })
  })
}
