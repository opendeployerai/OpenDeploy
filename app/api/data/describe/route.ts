import { NextResponse } from 'next/server'

import { dataMigrationErrorResponse } from '@/lib/api/data-migration-errors'
import { routeDetailRead, withDetail } from '@/lib/api/detail'
import { jsonError, withApiErrors } from '@/lib/api/errors'
import { getDataMigrationService } from '@/lib/data-migration/service'

export const runtime = 'nodejs'

/**
 * One object's fields as the plan editor shows them, from both orgs'
 * describes (`?source=&target=&object=`): status and reason per field, the
 * preselected fields, External ID choices, and default Lookup_Rules (R2.3).
 * `detail` carries the older Read_Time of the two Object_Describes
 * (org-metadata-cache R2.4); `?refresh=1` reads both again (R3.2, R3.6), and
 * a failed read with a Stored_Copy is 200 with the copy and
 * `detail.refreshError` (R3.8).
 */
export async function GET(request: Request) {
  const params = new URL(request.url).searchParams
  const source = params.get('source')?.trim()
  const target = params.get('target')?.trim()
  const object = params.get('object')?.trim()
  if (!source || !target) return jsonError(400, 'invalid_query', 'Choose a source and a target Environment.')
  if (!object) return jsonError(400, 'invalid_query', 'Choose an object to describe.')
  const read = routeDetailRead(request)
  return withApiErrors(async () => {
    const result = await getDataMigrationService().describeObject({ sourceEnvId: source, targetEnvId: target, object }, read)
    if (!result.ok) return dataMigrationErrorResponse(result.error)
    return NextResponse.json(withDetail(result.value, read.detail.meta('object_describe')))
  })
}
