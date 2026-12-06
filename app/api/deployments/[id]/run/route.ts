import { NextResponse } from 'next/server'
import { startDeployment, type StartDeploymentResult } from '@/lib/deployment-store'
import { requireUser, withStoreErrors } from '@/lib/supabase/route-auth'

type FailureReason = Extract<StartDeploymentResult, { ok: false }>['reason']

const FAILURE_STATUS: Record<FailureReason, number> = {
  not_found: 404,
  not_queued: 409,
  environment_busy: 409,
}

const FAILURE_MESSAGE: Record<FailureReason, string> = {
  not_found: 'Deployment not found.',
  not_queued: 'Only queued deployments can be started.',
  environment_busy: 'Another deployment is already running on this environment.',
}

export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params
  const auth = await requireUser()
  if (!auth.ok) return auth.response
  return withStoreErrors(async () => {
    const result = await startDeployment(auth.db, id)
    if (!result.ok) {
      return NextResponse.json(
        { error: FAILURE_MESSAGE[result.reason] },
        { status: FAILURE_STATUS[result.reason] },
      )
    }
    return NextResponse.json({ deployment: result.deployment })
  })
}
