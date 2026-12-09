import { NextResponse } from 'next/server'
import { z } from 'zod'

import { jsonError, withApiErrors } from '@/lib/api/errors'
import { getStorage } from '@/lib/storage'
import type { AuditFilter } from '@/mcp/audit'

export const runtime = 'nodejs'

const ACTIVITY_DEFAULT_LIMIT = 50
const ACTIVITY_MAX_LIMIT = 200

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/

/**
 * A date or date-time as the ISO-8601 form stored in `at`. A plain date
 * covers the whole UTC day: `since` from its start, `until` to its end.
 */
function toInstant(value: string, edge: 'start' | 'end'): string | null {
  const text = DATE_ONLY.test(value) ? `${value}T${edge === 'start' ? '00:00:00.000' : '23:59:59.999'}Z` : value
  const time = Date.parse(text)
  return Number.isNaN(time) ? null : new Date(time).toISOString()
}

const Optional = z.string().trim().min(1).max(500).optional()

const ActivityQuery = z.object({
  client: Optional,
  tool: Optional,
  outcome: z.enum(['ok', 'error', 'denied', 'replayed']).optional(),
  kind: z.enum(['tool', 'approval']).optional(),
  since: Optional,
  until: Optional,
  relatedId: Optional,
  cursor: z.string().regex(/^\d{1,15}$/, 'The cursor is not valid.').optional(),
  limit: z.coerce.number().int().min(1).max(ACTIVITY_MAX_LIMIT).optional(),
})

/**
 * Agent_Activity_Log entries, newest first, filtered by client, tool, outcome,
 * date, or a related deployment, Promotion, Pipeline_Run, User_Story, or
 * Approval_Request id, with a keyset cursor (R25.6, R25.7). Stored arguments
 * are already redacted (R3.5, R23.2).
 */
export async function GET(request: Request) {
  return withApiErrors(async () => {
    const params = new URL(request.url).searchParams
    const raw: Record<string, string> = {}
    for (const key of Object.keys(ActivityQuery.shape)) {
      const value = params.get(key)
      if (value !== null && value !== '') raw[key] = value
    }
    const parsed = ActivityQuery.safeParse(raw)
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      const where = issue && issue.path.length > 0 ? `${issue.path.join('.')}: ` : ''
      return jsonError(400, 'invalid_query', `Invalid activity filter. ${where}${issue?.message ?? ''}`.trim())
    }
    const query = parsed.data

    const filter: AuditFilter = { limit: query.limit ?? ACTIVITY_DEFAULT_LIMIT }
    if (query.client) filter.client = query.client
    if (query.tool) filter.tool = query.tool
    if (query.outcome) filter.outcome = query.outcome
    if (query.kind) filter.kind = query.kind
    if (query.relatedId) filter.relatedId = query.relatedId
    if (query.cursor) filter.cursor = query.cursor
    for (const [key, edge] of [['since', 'start'], ['until', 'end']] as const) {
      const value = query[key]
      if (value === undefined) continue
      const instant = toInstant(value, edge)
      if (instant === null) return jsonError(400, 'invalid_query', `Invalid activity filter. ${key}: not a date.`)
      filter[key] = instant
    }

    const page = await getStorage().agentAudit.list(filter)
    return NextResponse.json({ items: page.items, nextCursor: page.nextCursor })
  })
}
