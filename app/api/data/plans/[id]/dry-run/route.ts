import { withApiErrors } from '@/lib/api/errors'
import { getDataMigrationService } from '@/lib/data-migration/service'

import { redactedResult } from '../../../runs/_shared'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

/**
 * Starts a Dry_Run of the plan and returns the pending run with 202 (R6.1).
 * A Dry_Run writes nothing to the target org, so it needs no typed label.
 */
export async function POST(_request: Request, { params }: RouteContext) {
  const { id } = await params
  return withApiErrors(async () => redactedResult(await getDataMigrationService().startDryRun(id, 'user'), 202))
}
