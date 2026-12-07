import { NextResponse, type NextRequest } from 'next/server'
import { checkRequest, serverPort } from '@/lib/request-guard'

// Rejects API requests that do not come from this machine's own UI (Req 1.5, 1.6).
export function proxy(request: NextRequest) {
  const result = checkRequest({
    method: request.method,
    host: request.headers.get('host'),
    origin: request.headers.get('origin'),
    port: serverPort(),
  })
  if (!result.ok) {
    return NextResponse.json({ error: result.reason }, { status: result.status })
  }
  return NextResponse.next()
}

export const config = {
  matcher: ['/api/:path*'],
}
