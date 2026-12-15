import { NextResponse } from 'next/server'

import { dataMigrationErrorResponse } from '@/lib/api/data-migration-errors'
import { jsonError, parseJsonBody, withApiErrors } from '@/lib/api/errors'
import { getDataMigrationService, type SavePlanInput } from '@/lib/data-migration/service'

import { PlanBody } from '../schema'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

/** One Migration_Plan, or 404 `not_found`. */
export async function GET(_request: Request, { params }: RouteContext) {
  const { id } = await params
  return withApiErrors(async () => {
    const plan = await getDataMigrationService().getPlan(id)
    if (!plan) return jsonError(404, 'not_found', 'The migration plan was not found.')
    return NextResponse.json({ plan })
  })
}

/** Updates a Migration_Plan (R1.6). 409 `plan_locked` while a run of the plan is active (R1.8). */
export async function PUT(request: Request, { params }: RouteContext) {
  const { id } = await params
  const body = await parseJsonBody(request, PlanBody)
  if (!body.ok) return body.response
  return withApiErrors(async () => {
    const result = await getDataMigrationService().savePlan({ ...(body.value as SavePlanInput), id })
    if (!result.ok) return dataMigrationErrorResponse(result.error)
    return NextResponse.json({ plan: result.value })
  })
}

/** Deletes a Migration_Plan; its run history is kept (R1.7). 409 `plan_locked` during an active run (R1.8). */
export async function DELETE(_request: Request, { params }: RouteContext) {
  const { id } = await params
  return withApiErrors(async () => {
    const result = await getDataMigrationService().deletePlan(id)
    if (!result.ok) return dataMigrationErrorResponse(result.error)
    return NextResponse.json({ deleted: true })
  })
}
