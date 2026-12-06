import { NextResponse } from 'next/server'
import { isEnvironmentId, type MetadataSourceResponse } from '@/lib/deployment-types'
import {
  getOrgBody,
  getOrgVersions,
  getSourceChanges,
  isComparableType,
} from '@/lib/source-org'

type RouteContext = {
  params: Promise<{ id: string; changeId: string }>
}

export async function GET(request: Request, { params }: RouteContext) {
  const { id, changeId } = await params

  if (!isEnvironmentId(id)) {
    return NextResponse.json({ error: 'Unknown environment.' }, { status: 404 })
  }

  const target = new URL(request.url).searchParams.get('target')
  if (!isEnvironmentId(target) || target === id) {
    return NextResponse.json(
      { error: 'Choose a valid target environment.' },
      { status: 400 },
    )
  }

  const change = getSourceChanges(id).find((candidate) => candidate.id === changeId)
  if (!change) {
    return NextResponse.json(
      { error: 'Change not found in the source environment.' },
      { status: 404 },
    )
  }

  const body: MetadataSourceResponse = {
    change,
    comparable: isComparableType(change.type),
    source: { environment: id, versions: getOrgVersions(change.id, id) },
    target: { environment: target, body: getOrgBody(change.id, target) },
  }

  return NextResponse.json(body)
}
