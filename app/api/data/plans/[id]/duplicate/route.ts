import { NextResponse } from 'next/server'
import { z } from 'zod'

import { dataMigrationErrorResponse } from '@/lib/api/data-migration-errors'
import { parseJsonBody, withApiErrors } from '@/lib/api/errors'
import { getDataMigrationService } from '@/lib/data-migration/service'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

// The name rules (R1.3) are checked by the service as `invalid_plan_name`.
const DuplicateBody = z.object({ name: z.string() })

/** Copies a Migration_Plan under a new name and returns the copy with 201 (R1.6). */
export async function POST(request: Request, { params }: RouteContext) {
  const { id } = await params
  const body = await parseJsonBody(request, DuplicateBody)
  if (!body.ok) return body.response
  return withApiErrors(async () => {
    const result = await getDataMigrationService().duplicatePlan(id, body.value.name)
    if (!result.ok) return dataMigrationErrorResponse(result.error)
    return NextResponse.json({ plan: result.value }, { status: 201 })
  })
}
