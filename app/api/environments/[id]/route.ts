import { NextResponse } from 'next/server'
import { z } from 'zod'

import { parseJsonBody, registryErrorResponse, withApiErrors } from '@/lib/api/errors'
import { removeEnvironment, renameEnvironment } from '@/lib/environments/registry'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

const RenameBody = z.object({
  label: z.string().max(1000),
})

/** Renames an Environment, with the same label rules as saving (Req 6.3). */
export async function PATCH(request: Request, { params }: RouteContext) {
  const { id } = await params
  const body = await parseJsonBody(request, RenameBody)
  if (!body.ok) return body.response
  return withApiErrors(async () => {
    const result = await renameEnvironment(id, body.value.label)
    if (!result.ok) return registryErrorResponse(result.error)
    return NextResponse.json({ environment: result.value })
  })
}

/** Removes an Environment; deployments that reference it are kept (Req 6.10). */
export async function DELETE(_request: Request, { params }: RouteContext) {
  const { id } = await params
  return withApiErrors(async () => {
    const result = await removeEnvironment(id)
    if (!result.ok) return registryErrorResponse(result.error)
    return NextResponse.json({ removed: true })
  })
}
