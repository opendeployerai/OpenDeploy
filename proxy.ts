import { updateSession } from '@/lib/supabase/proxy'
import type { NextRequest } from 'next/server'

export async function proxy(request: NextRequest) {
  return updateSession(request)
}

export const config = {
  matcher: [
    '/dashboard/:path*',
    '/assistant/:path*',
    '/deployments/:path*',
    '/api/assistant/:path*',
    '/api/chats',
    '/api/chats/:path*',
    '/api/deployments/:path*',
    '/api/environments/:path*',
  ],
}
