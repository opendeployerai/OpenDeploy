import { NextResponse } from 'next/server'

import { approvalNotFound, approvalView, loadApproval, rejectFailureResponse } from '@/lib/api/approvals'
import { withApiErrors } from '@/lib/api/errors'
import { getConfig } from '@/lib/config'
import { getStorage } from '@/lib/storage'
import { getMcpServices } from '@/mcp/services'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

/**
 * Rejects a pending Approval_Request (R7.11, R25.4). The deployment stays
 * queued; a promotion's Pipeline_Run fails with "rejected by the Local_User".
 */
export async function POST(_request: Request, { params }: RouteContext) {
  const { id } = await params
  return withApiErrors(async () => {
    const storage = getStorage()
    const { approvals } = getMcpServices()
    if (!(await loadApproval(storage, approvals, id, getConfig().orgSource))) return approvalNotFound()
    const result = await approvals.reject(id)
    if (!result.ok) return rejectFailureResponse(storage, approvals, id, result)
    return NextResponse.json({ approval: await approvalView(storage, result.request) })
  })
}
