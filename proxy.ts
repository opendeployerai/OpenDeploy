import { NextResponse, type NextRequest } from 'next/server'
import { checkHost, checkRequest, serverPort } from '@/lib/request-guard'

// Rejects API requests that do not come from this machine's own UI (Req 1.5, 1.6).
//
// `/mcp` gets only the Host check here (mcp-server R2.4). Its Origin, enabled,
// and bearer-token rules need the database and run in `app/mcp/route.ts`
// through `checkMcpRequest`; an absent Origin is normal for MCP clients, so the
// strict `/api` Origin rule must not apply to it (R2.6, R2.8).
export function proxy(request: NextRequest) {
  const host = request.headers.get('host')
  const port = serverPort()
  const result =
    request.nextUrl.pathname === '/mcp'
      ? checkHost(host, port)
      : checkRequest({ method: request.method, host, origin: request.headers.get('origin'), port })
  if (!result.ok) {
    return NextResponse.json({ error: result.reason }, { status: result.status })
  }
  return NextResponse.next()
}

export const config = {
  matcher: ['/api/:path*', '/mcp'],
}
