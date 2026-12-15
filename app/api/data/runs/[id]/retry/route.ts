import { parseOptionalJsonBody, withApiErrors } from '@/lib/api/errors'
import { getDataMigrationService } from '@/lib/data-migration/service'

import { redactedResult, TypedLabelBody } from '../../_shared'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

/**
 * Starts a Retry_Run of the failed rows and returns it with 202 (R10.6). A
 * Production_Environment target needs `typedLabel` (R13.2, R13.3).
 */
export async function POST(request: Request, { params }: RouteContext) {
  const { id } = await params
  const body = await parseOptionalJsonBody(request, TypedLabelBody)
  if (!body.ok) return body.response
  return withApiErrors(async () => redactedResult(await getDataMigrationService().retry(id, body.value.typedLabel), 202))
}
