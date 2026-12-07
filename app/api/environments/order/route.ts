import { NextResponse } from 'next/server'
import { z } from 'zod'

import { parseJsonBody, registryErrorResponse, withApiErrors } from '@/lib/api/errors'
import { reorderEnvironments } from '@/lib/environments/registry'

export const runtime = 'nodejs'

const OrderBody = z.object({
  ids: z.array(z.string().min(1).max(100)).max(500),
})

/** Saves a new pipeline order; `ids` must list every saved Environment exactly once (Req 6.7). */
export async function PUT(request: Request) {
  const body = await parseJsonBody(request, OrderBody)
  if (!body.ok) return body.response
  return withApiErrors(async () => {
    const result = await reorderEnvironments(body.value.ids)
    if (!result.ok) return registryErrorResponse(result.error)
    return NextResponse.json({ environments: result.value })
  })
}
