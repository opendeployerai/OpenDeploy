import { z } from 'zod'

import { dataResultResponse } from '@/lib/api/data-migration-errors'
import { parseOptionalJsonBody, withApiErrors } from '@/lib/api/errors'
import { getDataMigrationService } from '@/lib/data-migration/service'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

const CopyBody = z.object({
  /** Required when the target is a Production_Environment (R13.2). */
  typedLabel: z.string().optional(),
})

/**
 * Starts a `copy_missing` run for the records only in the source of a fresh
 * plan comparison and returns the run with 202 (R16.1). Refusals map to
 * `comparison_stale` 410, `confirmation_mismatch` 400, `target_busy` and
 * `plan_locked` 409, and `not_found` 404.
 */
export async function POST(request: Request, { params }: RouteContext) {
  const { id } = await params
  const body = await parseOptionalJsonBody(request, CopyBody)
  if (!body.ok) return body.response
  return withApiErrors(async () => {
    const result = await getDataMigrationService().copyMissing(id, body.value.typedLabel, 'user')
    return dataResultResponse(result, 202)
  })
}
