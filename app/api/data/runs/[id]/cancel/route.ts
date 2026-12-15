import { withApiErrors } from '@/lib/api/errors'
import { getDataMigrationService } from '@/lib/data-migration/service'

import { redactedResult } from '../../_shared'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

/** Asks the run to stop; the executor stops after the current batch (R10.7). Returns the run. */
export async function POST(_request: Request, { params }: RouteContext) {
  const { id } = await params
  return withApiErrors(async () => redactedResult(await getDataMigrationService().cancel(id)))
}
