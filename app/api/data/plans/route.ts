import { NextResponse } from 'next/server'

import { dataMigrationErrorResponse } from '@/lib/api/data-migration-errors'
import { parseJsonBody, withApiErrors } from '@/lib/api/errors'
import { getDataMigrationService, type SavePlanInput } from '@/lib/data-migration/service'

import { PlanBody } from './schema'

export const runtime = 'nodejs'

/** Every Migration_Plan of the current mode, with Environment labels and the latest run (R1.1). */
export async function GET() {
  return withApiErrors(async () => {
    const plans = await getDataMigrationService().listPlans()
    return NextResponse.json({ plans })
  })
}

/** Creates a Migration_Plan and returns it with 201 (R1.2 to R1.5). */
export async function POST(request: Request) {
  const body = await parseJsonBody(request, PlanBody)
  if (!body.ok) return body.response
  return withApiErrors(async () => {
    const result = await getDataMigrationService().savePlan(body.value as SavePlanInput)
    if (!result.ok) return dataMigrationErrorResponse(result.error)
    return NextResponse.json({ plan: result.value }, { status: 201 })
  })
}
