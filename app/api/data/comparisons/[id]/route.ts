import { NextResponse } from 'next/server'

import { jsonError, withApiErrors } from '@/lib/api/errors'
import { getDataMigrationService } from '@/lib/data-migration/service'
import type { ComparisonPage } from '@/lib/data-migration/service-comparisons'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

function nonNegativeInt(raw: string | null): number | undefined | null {
  if (raw === null) return undefined
  const value = Number(raw)
  return Number.isInteger(value) && value >= 0 ? value : null
}

/**
 * Returns a Data_Comparison with its category counts and one page of the
 * different records of one object (R15.12). Query: `?object=&offset=&limit=`.
 * The service clamps the limit to 1..200.
 */
export async function GET(request: Request, { params }: RouteContext) {
  const { id } = await params
  const query = new URL(request.url).searchParams
  const offset = nonNegativeInt(query.get('offset'))
  const limit = nonNegativeInt(query.get('limit'))
  if (offset === null || limit === null) {
    return jsonError(400, 'invalid_query', 'The offset and limit must be whole numbers of 0 or more.')
  }
  const page: ComparisonPage = { offset, limit }
  const object = query.get('object')
  if (object !== null && object !== '') page.object = object

  return withApiErrors(async () => {
    const view = await getDataMigrationService().getComparison(id, page)
    if (!view) return jsonError(404, 'not_found', `No data comparison with id ${id} exists.`)
    return NextResponse.json(view)
  })
}
