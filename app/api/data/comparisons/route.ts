import { NextResponse } from 'next/server'
import { z } from 'zod'

import { dataResultResponse } from '@/lib/api/data-migration-errors'
import { jsonError, parseJsonBody, withApiErrors } from '@/lib/api/errors'
import { getDataMigrationService } from '@/lib/data-migration/service'
import type { ComparisonInput } from '@/lib/data-migration/service-comparisons'
import { MIGRATION_LIST_DEFAULT, MIGRATION_LIST_MAX } from '@/lib/storage/types'

export const runtime = 'nodejs'

const SoqlFilterBody = z.object({
  condition: z.string().nullable(),
  limit: z.number().int().nullable(),
})

const MatchKeyBody = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('id_map') }),
  z.object({ kind: z.literal('external_id'), field: z.string().min(1) }),
  z.object({ kind: z.literal('composite'), fields: z.array(z.string().min(1)).min(1).max(3) }),
])

const ObjectBody = z.object({
  object: z.string().min(1),
  comparedFields: z.array(z.string().min(1)).optional(),
  sourceFilter: SoqlFilterBody.optional(),
  targetFilter: SoqlFilterBody.nullable().optional(),
  matchKey: MatchKeyBody.optional(),
})

/** A plan comparison, or one object between two saved Environments (R15.1, R15.2). */
const StartBody = z.union([
  z.object({ planId: z.string().min(1), objects: z.array(ObjectBody).optional() }).strict(),
  z.object({ sourceEnvId: z.string().min(1), targetEnvId: z.string().min(1), object: ObjectBody }).strict(),
])

/** Lists the Data_Comparisons of the current mode, newest first (`?limit=`, at most 100). */
export async function GET(request: Request) {
  const raw = new URL(request.url).searchParams.get('limit')
  let limit = MIGRATION_LIST_DEFAULT
  if (raw !== null) {
    const parsed = Number(raw)
    if (!Number.isInteger(parsed) || parsed < 1) {
      return jsonError(400, 'invalid_query', 'The limit must be a positive whole number.')
    }
    limit = Math.min(parsed, MIGRATION_LIST_MAX)
  }
  return withApiErrors(async () => {
    const comparisons = await getDataMigrationService().listComparisons(limit)
    return NextResponse.json({ comparisons })
  })
}

/**
 * Stores a Data_Comparison and returns it with 202. The MigrationExecutor
 * runs it on its next tick (R15.1).
 */
export async function POST(request: Request) {
  const body = await parseJsonBody(request, StartBody)
  if (!body.ok) return body.response
  return withApiErrors(async () => {
    const result = await getDataMigrationService().startComparison(body.value as ComparisonInput, 'user')
    return dataResultResponse(result, 202)
  })
}
