import { NextResponse } from 'next/server'
import { z } from 'zod'

import { jsonError, parseJsonBody, parseOptionalJsonBody, withApiErrors } from '@/lib/api/errors'
import { loginErrorResponse } from '@/lib/api/org-lifecycle-errors'
import { getLoginManager, type LoginStartInput } from '@/lib/orgs/login'

export const runtime = 'nodejs'

// `loginType` is checked by the LoginManager, so an unknown type is `invalid_login_type`.
const StartBody = z.object({
  loginType: z.string(),
  alias: z.string(),
  customUrl: z.string().nullish(),
  expectUsername: z.string().nullish(),
})

const CancelBody = z.object({ id: z.string().optional() })

/**
 * Starts a Login_Request (`sf org login web`) and returns its `waiting` state
 * at once with 202 (R1.3). A second request while one waits is 409
 * `login_in_progress` with `waitingAlias` (R1.10).
 */
export async function POST(request: Request) {
  const body = await parseJsonBody(request, StartBody)
  if (!body.ok) return body.response
  return withApiErrors(async () => {
    const result = await getLoginManager().start(body.value as LoginStartInput)
    if (!result.ok) return loginErrorResponse(result.error)
    return NextResponse.json(result.value, { status: 202 })
  })
}

/** The current Login_Request state: idle, waiting, or how the last one ended (R1.7, R1.14). */
export async function GET() {
  return withApiErrors(async () => NextResponse.json(getLoginManager().status()))
}

/**
 * Cancels the waiting Login_Request whose id is given as `?id=` or `{ id }`
 * (R1.8). Returns the resulting state; an id that is not waiting changes nothing.
 */
export async function DELETE(request: Request) {
  let id = new URL(request.url).searchParams.get('id')
  if (!id) {
    const body = await parseOptionalJsonBody(request, CancelBody)
    if (!body.ok) return body.response
    id = body.value.id ?? null
  }
  if (!id) return jsonError(400, 'invalid_query', 'Give the id of the login to cancel.')
  const loginId = id
  return withApiErrors(async () => NextResponse.json(getLoginManager().cancel(loginId)))
}
