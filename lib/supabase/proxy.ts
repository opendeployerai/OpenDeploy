import { createServerClient } from '@supabase/ssr'
import { NextResponse, type NextRequest } from 'next/server'

export async function updateSession(request: NextRequest) {
  let response = NextResponse.next({ request })

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ??
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookieOptions: { secure: process.env.NODE_ENV === 'production' },
      cookies: {
        getAll() {
          return request.cookies.getAll()
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value))
          response = NextResponse.next({ request })
          cookiesToSet.forEach(({ name, value, options }) =>
            response.cookies.set(name, value, options),
          )
        },
      },
    },
  )

  const {
    data: { user },
  } = await supabase.auth.getUser()

  const pathname = request.nextUrl.pathname
  const isProtected =
    pathname.startsWith('/dashboard') ||
    pathname.startsWith('/assistant') ||
    pathname.startsWith('/deployments') ||
    pathname.startsWith('/api/chats') ||
    pathname.startsWith('/api/assistant') ||
    pathname.startsWith('/api/deployments') ||
    pathname.startsWith('/api/environments')

  if (!user && isProtected) {
    if (pathname.startsWith('/api/')) {
      const unauthorized = NextResponse.json(
        { error: 'Sign in to continue.' },
        { status: 401 },
      )
      response.cookies.getAll().forEach((cookie) => unauthorized.cookies.set(cookie))
      return unauthorized
    }

    const login = NextResponse.redirect(new URL('/login', request.url))
    response.cookies.getAll().forEach((cookie) => login.cookies.set(cookie))
    return login
  }

  return response
}
