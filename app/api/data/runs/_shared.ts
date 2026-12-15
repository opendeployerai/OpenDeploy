/**
 * Helpers shared by the run routes (`app/api/data/plans/[id]/dry-run`,
 * `plans/[id]/runs`, and `runs/**`). Error codes map to statuses through
 * `lib/api/data-migration-errors.ts`.
 */
import { z } from 'zod'

import { dataResultResponse } from '@/lib/api/data-migration-errors'
import type { DataResult } from '@/lib/data-migration/types'
import { redact } from '@/lib/salesforce/redact'

/**
 * Body of the actions that may write to a Production_Environment target:
 * `typedLabel` must equal the target's label exactly (R13.2, R13.3). The
 * service checks it; the route only bounds its size.
 */
export const TypedLabelBody = z.object({
  typedLabel: z.string().max(200).optional(),
})

/** Body of `POST /api/data/plans/[id]/runs`. */
export const StartRunBody = TypedLabelBody.extend({
  idempotencyKey: z.string().min(1).max(200).optional(),
})

/** A service result as a response, with secrets redacted from the value. */
export function redactedResult<T>(result: DataResult<T>, status = 200): Response {
  return dataResultResponse(result.ok ? { ok: true, value: redact(result.value) } : result, status)
}
