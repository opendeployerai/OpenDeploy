import { NextResponse } from 'next/server'

import { jsonError, parseOptionalJsonBody, withApiErrors } from '@/lib/api/errors'
import { getDataMigrationService } from '@/lib/data-migration/service'
import { redact } from '@/lib/salesforce/redact'
import { getStorage } from '@/lib/storage'
import { MIGRATION_LIST_DEFAULT, MIGRATION_LIST_MAX } from '@/lib/storage/types'

import { redactedResult, StartRunBody } from '../../../runs/_shared'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

/**
 * Runs of the plan, newest first (R10.1). `?limit=` is 1 to 100, default 20.
 * A plan of another mode, or a deleted plan, is not found.
 */
export async function GET(request: Request, { params }: RouteContext) {
  const { id } = await params
  const raw = new URL(request.url).searchParams.get('limit')
  let limit = MIGRATION_LIST_DEFAULT
  if (raw !== null) {
    const parsed = Number(raw)
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > MIGRATION_LIST_MAX) {
      return jsonError(400, 'invalid_query', `limit must be a whole number from 1 to ${MIGRATION_LIST_MAX}.`)
    }
    limit = parsed
  }
  return withApiErrors(async () => {
    const plan = await getDataMigrationService().getPlan(id)
    if (!plan) return jsonError(404, 'not_found', `No migration plan with id ${id} exists.`)
    const runs = await getStorage().migrationRuns.listForPlan(plan.id, limit)
    return NextResponse.json({ runs: redact(runs) })
  })
}

/**
 * Starts a run of the plan and returns the pending run with 202. A
 * Production_Environment target needs `typedLabel` equal to its label
 * (R13.2, R13.3); a busy target is 409 `target_busy` (R13.5).
 */
export async function POST(request: Request, { params }: RouteContext) {
  const { id } = await params
  const body = await parseOptionalJsonBody(request, StartRunBody)
  if (!body.ok) return body.response
  return withApiErrors(async () => redactedResult(await getDataMigrationService().startRun(id, body.value, 'user'), 202))
}
