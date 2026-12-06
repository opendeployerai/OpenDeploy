import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'

export async function POST(request: Request) {
  const body: unknown = await request.json().catch(() => null)
  if (typeof body !== 'object' || body === null || !('email' in body) || !('password' in body)) {
    return NextResponse.json({ error: 'Enter your email and password.' }, { status: 400 })
  }

  const { email, password } = body as { email: unknown; password: unknown }
  if (
    typeof email !== 'string' ||
    email.length > 254 ||
    typeof password !== 'string' ||
    password.length < 1 ||
    password.length > 128
  ) {
    return NextResponse.json({ error: 'Enter a valid email and password.' }, { status: 400 })
  }

  const supabase = await createClient()
  const { data, error } = await supabase.auth.signInWithPassword({
    email: email.trim().toLowerCase(),
    password,
  })

  if (error) {
    if (error.code === 'email_not_confirmed') {
      return NextResponse.json({ error: 'Confirm your email before signing in.' }, { status: 403 })
    }
    if (error.status === 429) {
      return NextResponse.json({ error: 'Too many attempts. Please try again shortly.' }, { status: 429 })
    }
    if (error.code === 'invalid_credentials' || error.code === 'user_not_found') {
      return NextResponse.json({ error: 'Email or password is incorrect.' }, { status: 401 })
    }
    return NextResponse.json({ error: 'Sign-in is temporarily unavailable. Please try again.' }, { status: 500 })
  }

  return NextResponse.json({ user: data.user })
}
