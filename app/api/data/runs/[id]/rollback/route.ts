import { parseOptionalJsonBody, withApiErrors } from '@/lib/api/errors'
import { getDataMigrationService } from '@/lib/data-migration/service'

import { redactedResult, TypedLabelBody } from '../../_shared'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

/**
 * The Rollback preview: records to delete and records that keep their
 * migrated values, per object in delete order (R12.1, R12.3).
 */
export async function GET(_request: Request, { params }: RouteContext) {
  const { id } = await params
  return withApiErrors(async () => redactedResult(await getDataMigrationService().rollbackPreview(id)))
}

/**
 * Starts a Rollback and returns it with 202 (R12.2). A Production_Environment
 * target needs `typedLabel` (R13.2, R13.3); expired Rollback data is 410.
 */
export async function POST(request: Request, { params }: RouteContext) {
  const { id } = await params
  const body = await parseOptionalJsonBody(request, TypedLabelBody)
  if (!body.ok) return body.response
  return withApiErrors(async () =>
    redactedResult(await getDataMigrationService().rollback(id, body.value.typedLabel), 202),
  )
}
