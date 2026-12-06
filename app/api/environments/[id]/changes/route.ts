import { NextResponse } from 'next/server'
import { isEnvironmentId } from '@/lib/deployment-types'
import { getSourceChanges } from '@/lib/source-org'

type RouteContext = {
  params: Promise<{ id: string }>
}

export async function GET(_request: Request, { params }: RouteContext) {
  const { id } = await params

  if (!isEnvironmentId(id)) {
    return NextResponse.json({ error: 'Unknown environment.' }, { status: 404 })
  }

  return NextResponse.json({ changes: getSourceChanges(id) })
}
