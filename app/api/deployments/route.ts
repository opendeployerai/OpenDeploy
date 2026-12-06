import { NextResponse } from 'next/server'
import { createDeployment, listDeployments } from '@/lib/deployment-store'
import { parseCreateDeploymentInput } from '@/lib/deployment-types'

export function GET() {
  return NextResponse.json({ deployments: listDeployments() })
}

export async function POST(request: Request) {
  const body: unknown = await request.json().catch(() => null)
  const parsed = parseCreateDeploymentInput(body)

  if (!parsed.ok) {
    return NextResponse.json({ error: parsed.error }, { status: 400 })
  }

  return NextResponse.json(
    { deployment: createDeployment(parsed.input) },
    { status: 201 },
  )
}
