import { NextResponse } from 'next/server'

import { listApprovals } from '@/lib/api/approvals'
import { jsonError, withApiErrors } from '@/lib/api/errors'
import { toApprovalView } from '@/lib/approvals/view'
import { getConfig } from '@/lib/config'
import { getStorage } from '@/lib/storage'
import type { ApprovalStatus } from '@/mcp/approvals/service'
import { getMcpServices } from '@/mcp/services'

export const runtime = 'nodejs'

const STATUSES: readonly ApprovalStatus[] = [
  'pending',
  'approved',
  'consumed',
  'rejected',
  'expired',
  'invalidated',
  'canceled',
  'failed_to_start',
]

function isStatus(value: string): value is ApprovalStatus {
  return (STATUSES as readonly string[]).includes(value)
}

/**
 * The Approval_Requests of the current mode, newest first (R25.1, R25.2).
 * `status` may repeat; `countOnly=1` answers `{ pending }` for the header
 * badge. Each pending request is re-checked first, so an expired one is
 * neither listed as pending nor counted.
 */
export async function GET(request: Request) {
  const params = new URL(request.url).searchParams
  const requested = params.getAll('status')
  const unknown = requested.find((value) => !isStatus(value))
  if (unknown !== undefined) {
    return jsonError(400, 'invalid_status', `Unknown approval status "${unknown.slice(0, 40)}".`, { allowed: STATUSES })
  }
  const countOnly = params.get('countOnly') === '1' || params.get('countOnly') === 'true'
  return withApiErrors(async () => {
    const storage = getStorage()
    const { approvals } = getMcpServices()
    const mode = getConfig().orgSource
    if (countOnly) {
      const pending = await listApprovals(storage, approvals, mode, ['pending'])
      return NextResponse.json({ pending: pending.length })
    }
    const statuses = requested.length > 0 ? (requested as ApprovalStatus[]) : null
    const items = await listApprovals(storage, approvals, mode, statuses)
    return NextResponse.json({ approvals: items.map(({ request: r, deployment }) => toApprovalView(r, deployment)) })
  })
}
