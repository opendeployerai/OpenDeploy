import { NextResponse } from 'next/server'
import {
  createSession,
  parseSignupInput,
  registerUser,
  SESSION_COOKIE,
  SESSION_COOKIE_OPTIONS,
} from '@/lib/auth'

export async function POST(request: Request) {
  const body: unknown = await request.json().catch(() => null)
  const parsed = parseSignupInput(body)

  if (!parsed.ok) {
    return NextResponse.json({ error: parsed.error }, { status: 400 })
  }

  const registered = await registerUser(parsed.input)
  if (!registered.ok) {
    return NextResponse.json({ error: registered.error }, { status: 409 })
  }

  const response = NextResponse.json({ user: registered.user }, { status: 201 })
  response.cookies.set(SESSION_COOKIE, createSession(registered.user), SESSION_COOKIE_OPTIONS)
  return response
}
