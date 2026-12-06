import { NextResponse, type NextRequest } from 'next/server'
import { getUserForSession, SESSION_COOKIE } from '@/lib/auth'

export function proxy(request: NextRequest) {
  const token = request.cookies.get(SESSION_COOKIE)?.value
  if (token && getUserForSession(token)) {
    return NextResponse.next()
  }

  if (request.nextUrl.pathname.startsWith('/api/')) {
    return NextResponse.json({ error: 'Sign in to continue.' }, { status: 401 })
  }

  return NextResponse.redirect(new URL('/login', request.url))
}

export const config = {
  matcher: [
    '/dashboard/:path*',
    '/deployments/:path*',
    '/api/deployments/:path*',
    '/api/environments/:path*',
  ],
}
