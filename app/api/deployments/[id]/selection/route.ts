import { NextResponse } from 'next/server'
import { getDeployment, saveSelection } from '@/lib/deployment-store'
import { parseSelectionInput } from '@/lib/deployment-types'
import { resolveSourceChanges } from '@/lib/source-org'
import { requireUser, withStoreErrors } from '@/lib/supabase/route-auth'

type RouteContext = {
  params: Promise<{ id: string }>
}

const NOT_DRAFT_MESSAGE = 'Only draft deployments can change their selection.'

export async function PUT(request: Request, { params }: RouteContext) {
  const { id } = await params
  const auth = await requireUser()
  if (!auth.ok) return auth.response
  const body: unknown = await request.json().catch(() => null)
  const parsed = parseSelectionInput(body)
  if (!parsed.ok) {
    return NextResponse.json({ error: parsed.error }, { status: 400 })
  }
  return withStoreErrors(async () => {
    const deployment = await getDeployment(auth.db, id)
    if (!deployment) {
      return NextResponse.json({ error: 'Deployment not found.' }, { status: 404 })
    }
    if (deployment.status !== 'draft') {
      return NextResponse.json({ error: NOT_DRAFT_MESSAGE }, { status: 409 })
    }
    const changes = resolveSourceChanges(deployment.source, parsed.input.changeIds)
    if (!changes) {
      return NextResponse.json(
        { error: 'Some selected changes are not in the source environment.' },
        { status: 400 },
      )
    }
    const result = await saveSelection(auth.db, id, changes)
    if (!result.ok) {
      const status = result.reason === 'not_found' ? 404 : 409
      const error = result.reason === 'not_found' ? 'Deployment not found.' : NOT_DRAFT_MESSAGE
      return NextResponse.json({ error }, { status })
    }
    return NextResponse.json({ deployment: result.deployment })
  })
}
