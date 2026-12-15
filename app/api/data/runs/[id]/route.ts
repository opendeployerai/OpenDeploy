import { NextResponse } from 'next/server'

import { jsonError, withApiErrors } from '@/lib/api/errors'
import { getDataMigrationService } from '@/lib/data-migration/service'
import { redact } from '@/lib/salesforce/redact'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

/** A run with its Run_Steps in order and its Retry_Runs, copy runs, and Rollbacks (R10.1). */
export async function GET(_request: Request, { params }: RouteContext) {
  const { id } = await params
  return withApiErrors(async () => {
    const view = await getDataMigrationService().getRun(id)
    if (!view) return jsonError(404, 'not_found', `No migration run with id ${id} exists.`)
    return NextResponse.json(redact(view))
  })
}
