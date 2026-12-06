import { NextResponse } from 'next/server'
import {
  createSession,
  parseLoginInput,
  SESSION_COOKIE,
  SESSION_COOKIE_OPTIONS,
  verifyCredentials,
} from '@/lib/auth'

export async function POST(request: Request) {
  const body: unknown = await request.json().catch(() => null)
  const parsed = parseLoginInput(body)

  if (!parsed.ok) {
    return NextResponse.json({ error: parsed.error }, { status: 400 })
  }

  const user = await verifyCredentials(parsed.input)
  if (!user) {
    return NextResponse.json({ error: 'Email or password is incorrect.' }, { status: 401 })
  }

  const response = NextResponse.json({ user })
  response.cookies.set(SESSION_COOKIE, createSession(user), SESSION_COOKIE_OPTIONS)
  return response
}
