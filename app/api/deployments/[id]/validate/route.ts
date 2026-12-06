import { NextResponse } from 'next/server'
import { getDeployment, listDeployments } from '@/lib/deployment-store'
import { validateDeployment } from '@/lib/deployment-validation'

type RouteContext = {
  params: Promise<{ id: string }>
}

export async function POST(_request: Request, { params }: RouteContext) {
  const { id } = await params
  const deployment = getDeployment(id)

  if (!deployment) {
    return NextResponse.json({ error: 'Deployment not found.' }, { status: 404 })
  }

  return NextResponse.json(validateDeployment(deployment, listDeployments()))
}
