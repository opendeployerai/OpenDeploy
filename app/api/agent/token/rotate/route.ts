import { NextResponse } from 'next/server'

import { tokenService } from '@/lib/agent/api'
import { withApiErrors } from '@/lib/api/errors'

export const runtime = 'nodejs'

/** Replaces the MCP_Token and returns the new one once; the old token stops working at once (R3.4). */
export async function POST() {
  return withApiErrors(async () => {
    const { token } = await tokenService().rotate()
    return NextResponse.json({ token }, { headers: { 'Cache-Control': 'no-store' } })
  })
}
