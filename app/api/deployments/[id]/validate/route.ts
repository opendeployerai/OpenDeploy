import { NextResponse } from 'next/server'
import { getDeployment, listDeployments } from '@/lib/deployment-store'
import { validateDeployment } from '@/lib/deployment-validation'
import { requireUser, withStoreErrors } from '@/lib/supabase/route-auth'

type RouteContext = {
  params: Promise<{ id: string }>
}

export async function POST(_request: Request, { params }: RouteContext) {
  const { id } = await params
  const auth = await requireUser()
  if (!auth.ok) return auth.response
  return withStoreErrors(async () => {
    const deployment = await getDeployment(auth.db, id)
    if (!deployment) {
      return NextResponse.json({ error: 'Deployment not found.' }, { status: 404 })
    }
    return NextResponse.json(validateDeployment(deployment, await listDeployments(auth.db)))
  })
}
