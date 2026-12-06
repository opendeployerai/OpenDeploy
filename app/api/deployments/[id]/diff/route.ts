import { NextResponse } from 'next/server'
import { buildChangeDiffs } from '@/lib/change-diff'
import { getDeployment } from '@/lib/deployment-store'

type RouteContext = {
  params: Promise<{ id: string }>
}

export async function GET(_request: Request, { params }: RouteContext) {
  const { id } = await params
  const deployment = getDeployment(id)

  if (!deployment) {
    return NextResponse.json({ error: 'Deployment not found.' }, { status: 404 })
  }

  return NextResponse.json({
    diffs: buildChangeDiffs(deployment.changes, deployment.source, deployment.target),
  })
}
