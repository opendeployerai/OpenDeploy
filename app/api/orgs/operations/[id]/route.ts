import { NextResponse } from 'next/server'

import { jsonError, withApiErrors } from '@/lib/api/errors'
import { getConfig } from '@/lib/config'
import { redact } from '@/lib/salesforce/redact'
import { getStorage } from '@/lib/storage'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

/** One Org_Operation of the current mode (R12.3). Another mode's id is not found. */
export async function GET(_request: Request, { params }: RouteContext) {
  const { id } = await params
  return withApiErrors(async () => {
    const operation = await getStorage().orgOperations.get(id)
    if (!operation || operation.mode !== getConfig().orgSource) {
      return jsonError(404, 'not_found', 'Org operation not found.')
    }
    return NextResponse.json({ operation: redact(operation) })
  })
}
