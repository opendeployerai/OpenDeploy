import { NextResponse } from 'next/server'

import { dataMigrationErrorResponse } from '@/lib/api/data-migration-errors'
import { jsonError, withApiErrors } from '@/lib/api/errors'
import { getDataMigrationService, type EnvironmentsInput } from '@/lib/data-migration/service'

export const runtime = 'nodejs'

/**
 * The objects the plan editor offers (R2.1): those that exist in both orgs and
 * can be queried and created. Reads `?source=&target=` Environment ids, or
 * `?planId=` to use a saved plan's Environments.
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
  return withApiErrors(async () => {
    const result = await getDataMigrationService().offeredObjects(input)
    if (!result.ok) return dataMigrationErrorResponse(result.error)
    return NextResponse.json({ objects: result.value })
  })
}
