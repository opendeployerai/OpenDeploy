import { NextResponse } from 'next/server'

import { LIVE_SESSION_MAX_AGE_MS } from '@/lib/agent/api'
import { withApiErrors } from '@/lib/api/errors'
import { getStorage } from '@/lib/storage'

export const runtime = 'nodejs'

/** Open MCP_Sessions of every process: rows with a heartbeat in the last 30 s (R24.6). */
export async function GET() {
  return withApiErrors(async () => {
    const rows = await getStorage().agentSessions.listLive(Date.now(), LIVE_SESSION_MAX_AGE_MS)
    return NextResponse.json({
      sessions: rows.map((row) => ({
        id: row.sessionId,
        transport: row.transport,
        clientName: row.clientName,
        clientVersion: row.clientVersion,
        startedAt: row.startedAt,
      })),
    })
  })
}
