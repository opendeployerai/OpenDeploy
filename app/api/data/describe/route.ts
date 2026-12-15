import { NextResponse } from 'next/server'

import { dataMigrationErrorResponse } from '@/lib/api/data-migration-errors'
import { jsonError, withApiErrors } from '@/lib/api/errors'
import { getDataMigrationService } from '@/lib/data-migration/service'

export const runtime = 'nodejs'

/**
 * One object's fields as the plan editor shows them, from both orgs'
 * describes (`?source=&target=&object=`): status and reason per field, the
 * preselected fields, External ID choices, and default Lookup_Rules (R2.3).
 */
export async function GET(request: Request) {
  const params = new URL(request.url).searchParams
  const source = params.get('source')?.trim()
  const target = params.get('target')?.trim()
  const object = params.get('object')?.trim()
  if (!source || !target) return jsonError(400, 'invalid_query', 'Choose a source and a target Environment.')
  if (!object) return jsonError(400, 'invalid_query', 'Choose an object to describe.')
  return withApiErrors(async () => {
    const result = await getDataMigrationService().describeObject({ sourceEnvId: source, targetEnvId: target, object })
    if (!result.ok) return dataMigrationErrorResponse(result.error)
    return NextResponse.json(result.value)
  })
}
