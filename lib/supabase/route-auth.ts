import type { SupabaseClient, User } from '@supabase/supabase-js'
import { NextResponse } from 'next/server'
import { DeploymentStoreError } from '@/lib/deployment-store'
import { createClient } from './server'

type Authed = { ok: true; db: SupabaseClient; user: User } | { ok: false; response: NextResponse }

export async function requireUser(): Promise<Authed> {
  const db = await createClient()
  const {
    data: { user },
  } = await db.auth.getUser()
  if (!user) {
    return {
      ok: false,
      response: NextResponse.json({ error: 'Sign in to continue.' }, { status: 401 }),
    }
  }
  return { ok: true, db, user }
}

// Runs a route handler body and turns database failures into a JSON 500.
export async function withStoreErrors(handler: () => Promise<NextResponse>): Promise<NextResponse> {
  try {
    return await handler()
  } catch (error) {
    if (error instanceof DeploymentStoreError) {
      console.error(error.message, error.cause)
      return NextResponse.json({ error: error.message }, { status: 500 })
    }
    throw error
  }
}
