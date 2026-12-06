import { NextResponse } from 'next/server'
import { createDeployment, listDeployments } from '@/lib/deployment-store'
import { parseCreateDeploymentInput } from '@/lib/deployment-types'
import { requireUser, withStoreErrors } from '@/lib/supabase/route-auth'

export async function GET() {
  const auth = await requireUser()
  if (!auth.ok) return auth.response
  return withStoreErrors(async () =>
    NextResponse.json({ deployments: await listDeployments(auth.db) }),
  )
}

export async function POST(request: Request) {
  const auth = await requireUser()
  if (!auth.ok) return auth.response
  const body: unknown = await request.json().catch(() => null)
  const parsed = parseCreateDeploymentInput(body)
  if (!parsed.ok) {
    return NextResponse.json({ error: parsed.error }, { status: 400 })
  }
  return withStoreErrors(async () =>
    NextResponse.json(
      { deployment: await createDeployment(auth.db, auth.user.id, parsed.input) },
      { status: 201 },
    ),
  )
}
