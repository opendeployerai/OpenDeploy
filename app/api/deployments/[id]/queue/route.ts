import { NextResponse } from 'next/server'
import { getDeployment, queueDeployment } from '@/lib/deployment-store'
import { resolveSourceChanges } from '@/lib/source-org'
import { requireUser, withStoreErrors } from '@/lib/supabase/route-auth'

type RouteContext = {
  params: Promise<{ id: string }>
}

const NOT_DRAFT_MESSAGE = 'Only draft deployments can be queued.'

export async function POST(_request: Request, { params }: RouteContext) {
  const { id } = await params
  const auth = await requireUser()
  if (!auth.ok) return auth.response
  return withStoreErrors(async () => {
    const deployment = await getDeployment(auth.db, id)
    if (!deployment) {
      return NextResponse.json({ error: 'Deployment not found.' }, { status: 404 })
    }
    if (deployment.status !== 'draft') {
      return NextResponse.json({ error: NOT_DRAFT_MESSAGE }, { status: 409 })
    }
    if (deployment.changes.length === 0) {
      return NextResponse.json(
        { error: 'Select at least one change before deploying.' },
        { status: 400 },
      )
    }
    const changes = resolveSourceChanges(
      deployment.source,
      deployment.changes.map((change) => change.id),
    )
    if (!changes) {
      return NextResponse.json(
        { error: 'Some selected changes are no longer in the source environment.' },
        { status: 400 },
      )
    }
    const result = await queueDeployment(auth.db, id, changes)
    if (!result.ok) {
      const status = result.reason === 'not_found' ? 404 : 409
      const error = result.reason === 'not_found' ? 'Deployment not found.' : NOT_DRAFT_MESSAGE
      return NextResponse.json({ error }, { status })
    }
    return NextResponse.json({ deployment: result.deployment })
  })
}
