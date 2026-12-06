import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'

export async function POST(request: Request) {
  const body: unknown = await request.json().catch(() => null)
  if (
    typeof body !== 'object' ||
    body === null ||
    !('name' in body) ||
    !('email' in body) ||
    !('password' in body)
  ) {
    return NextResponse.json({ error: 'Complete all fields to create your account.' }, { status: 400 })
  }

  const { name, email, password } = body as { name: unknown; email: unknown; password: unknown }
  if (
    typeof name !== 'string' || name.trim().length < 1 || name.trim().length > 80 ||
    typeof email !== 'string' || email.trim().length > 254 || !/^\S+@\S+\.\S+$/.test(email.trim()) ||
    typeof password !== 'string' || password.length < 8 || password.length > 128
  ) {
    return NextResponse.json({ error: 'Enter a valid name, email, and password of at least 8 characters.' }, { status: 400 })
  }

  const supabase = await createClient()
  const { data, error } = await supabase.auth.signUp({
    email: email.trim().toLowerCase(),
    password,
    options: {
      data: { display_name: name.trim() },
      // The dev override never applies in production builds.
      emailRedirectTo:
        (process.env.NODE_ENV !== 'production' &&
          process.env.NEXT_PUBLIC_DEV_SUPABASE_REDIRECT_URL) ||
        new URL('/auth/callback?next=/dashboard', request.url).toString(),
    },
  })

  if (error) {
    if (error.status === 429) {
      return NextResponse.json({ error: 'Too many attempts. Please try again shortly.' }, { status: 429 })
    }
    if (error.code === 'weak_password') {
      return NextResponse.json({ error: 'Choose a stronger password and try again.' }, { status: 400 })
    }
    if (error.code === 'email_address_invalid') {
      return NextResponse.json({ error: 'Use an email address that can receive a confirmation link.' }, { status: 400 })
    }
    if (error.code === 'email_exists' || error.code === 'user_already_exists') {
      return NextResponse.json({ error: 'Could not create your account. Check your details and try again.' }, { status: 400 })
    }
    return NextResponse.json({ error: 'Account creation is temporarily unavailable. Please try again.' }, { status: 500 })
  }

  return NextResponse.json(
    { confirmationRequired: !data.session },
    { status: 201 },
  )
}
