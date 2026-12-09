import { NextResponse } from 'next/server'

import { approvalDetailView, approvalNotFound, loadApproval } from '@/lib/api/approvals'
import { withApiErrors } from '@/lib/api/errors'
import { getConfig } from '@/lib/config'
import { getStorage } from '@/lib/storage'
import { getMcpServices } from '@/mcp/services'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

/**
 * One Approval_Request of the current mode, re-checked first, with what the
 * Local_User reviews before approving: the selected Changes, the comparison
 * screen, the validation and test level, quick deploy eligibility, and for a
 * promotion its User_Stories and Promotion_Branch (R25.3).
 */
export async function GET(_request: Request, { params }: RouteContext) {
  const { id } = await params
  return withApiErrors(async () => {
    const storage = getStorage()
    const request = await loadApproval(storage, getMcpServices().approvals, id, getConfig().orgSource)
    if (!request) return approvalNotFound()
    return NextResponse.json({ approval: await approvalDetailView(storage, request) })
  })
}
