import { NextResponse } from 'next/server'

import { dataMigrationErrorResponse } from '@/lib/api/data-migration-errors'
import { routeDetailRead, withDetail } from '@/lib/api/detail'
import { jsonError, withApiErrors } from '@/lib/api/errors'
import { getDataMigrationService, type EnvironmentsInput } from '@/lib/data-migration/service'

export const runtime = 'nodejs'

/**
 * The objects the plan editor offers (R2.1): those that exist in both orgs and
 * can be queried and created. Reads `?source=&target=` Environment ids, or
 * `?planId=` to use a saved plan's Environments. `detail` carries the older
 * Read_Time of the two orgs' Object_Lists (org-metadata-cache R3.1);
 * `?refresh=1` reads both again (R3.6), and a failed read with a Stored_Copy
 * is 200 with the copy and `detail.refreshError` (R3.8).
 */
export async function GET(request: Request) {
  const params = new URL(request.url).searchParams
  const planId = params.get('planId')?.trim()
  const source = params.get('source')?.trim()
  const target = params.get('target')?.trim()
  let input: EnvironmentsInput
  if (planId) input = { planId }
  else if (source && target) input = { sourceEnvId: source, targetEnvId: target }
  else return jsonError(400, 'invalid_query', 'Choose a source and a target Environment.')
  const read = routeDetailRead(request)
  return withApiErrors(async () => {
    const result = await getDataMigrationService().offeredObjects(input, read)
    if (!result.ok) return dataMigrationErrorResponse(result.error)
    // Both orgs' Object_Lists: the older Read_Time of the two (org-metadata-cache R3.1).
    return NextResponse.json(withDetail({ objects: result.value }, read.detail.meta('object_list')))
  })
}
