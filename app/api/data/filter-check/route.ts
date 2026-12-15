import { NextResponse } from 'next/server'
import { z } from 'zod'

import { dataMigrationErrorResponse } from '@/lib/api/data-migration-errors'
import { parseJsonBody, withApiErrors } from '@/lib/api/errors'
import { getDataMigrationService } from '@/lib/data-migration/service'

export const runtime = 'nodejs'

// The condition and limit are checked by the service's SOQL_Filter guard,
// so a bad value is `invalid_filter` with the reason.
const FilterCheckBody = z.object({
  sourceEnvId: z.string().min(1),
  object: z.string().min(1),
  filter: z.object({
    condition: z.string().nullable(),
    limit: z.number().nullable(),
  }),
})

/** Checks a SOQL_Filter and returns how many source records it matches (R2.9). */
export async function POST(request: Request) {
  const body = await parseJsonBody(request, FilterCheckBody)
  if (!body.ok) return body.response
  return withApiErrors(async () => {
    const result = await getDataMigrationService().checkFilter(body.value)
    if (!result.ok) return dataMigrationErrorResponse(result.error)
    return NextResponse.json(result.value)
  })
}
