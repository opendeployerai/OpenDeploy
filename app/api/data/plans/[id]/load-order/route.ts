import { NextResponse } from 'next/server'

import { dataMigrationErrorResponse } from '@/lib/api/data-migration-errors'
import { withApiErrors } from '@/lib/api/errors'
import { getDataMigrationService } from '@/lib/data-migration/service'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

/** The plan's Load_Order with its deferred In_Plan_Lookups and External_Lookups (R3.5). */
export async function GET(_request: Request, { params }: RouteContext) {
  const { id } = await params
  return withApiErrors(async () => {
    const result = await getDataMigrationService().loadOrder(id)
    if (!result.ok) return dataMigrationErrorResponse(result.error)
    return NextResponse.json(result.value)
  })
}
