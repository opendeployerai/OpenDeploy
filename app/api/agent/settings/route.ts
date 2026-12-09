import { NextResponse } from 'next/server'
import { z } from 'zod'

import { fillMissingLevels, readSettingsView, tokenService } from '@/lib/agent/api'
import { jsonError, parseJsonBody, withApiErrors } from '@/lib/api/errors'
import { getStorage } from '@/lib/storage'
import { AUDIT_RETENTION_MAX_DAYS, AUDIT_RETENTION_MIN_DAYS, type AgentSettings } from '@/lib/storage/types'
import { getHttpSessions } from '@/mcp/http/sessions'

export const runtime = 'nodejs'

const SettingsPatch = z
  .object({
    enabled: z.boolean().optional(),
    httpEnabled: z.boolean().optional(),
    elicitationApproval: z.boolean().optional(),
    // The range is checked below so a rejected value gets its own code and the kept settings (R23.5).
    auditRetentionDays: z.unknown().optional(),
  })
  .strict()

function validRetention(days: unknown): days is number {
  return (
    typeof days === 'number' &&
    Number.isInteger(days) &&
    days >= AUDIT_RETENTION_MIN_DAYS &&
    days <= AUDIT_RETENTION_MAX_DAYS
  )
}

/** The agent settings. Never carries the MCP_Token (R3.5). */
export async function GET() {
  return withApiErrors(async () => NextResponse.json({ settings: await readSettingsView() }))
}

/**
 * Changes the agent settings (R24.2). Turning Agent_Access on fills missing
 * levels (R6.5); turning HTTP on creates a token when none exists and returns
 * it in this response only (R3.1, R3.3); turning HTTP off closes the open HTTP
 * MCP_Sessions (R3.6).
 */
export async function PATCH(request: Request) {
  const body = await parseJsonBody(request, SettingsPatch)
  if (!body.ok) return body.response
  return withApiErrors(async () => {
    const storage = getStorage()
    const { auditRetentionDays, ...flags } = body.value
    if (auditRetentionDays !== undefined && !validRetention(auditRetentionDays)) {
      return jsonError(
        400,
        'invalid_retention',
        `The retention period must be a whole number of days from ${AUDIT_RETENTION_MIN_DAYS} to ${AUDIT_RETENTION_MAX_DAYS}.`,
        { settings: await readSettingsView(storage) },
      )
    }

    const patch: Partial<AgentSettings> = { ...flags }
    if (auditRetentionDays !== undefined) patch.auditRetentionDays = auditRetentionDays
    await storage.agentSettings.set(patch)

    if (patch.enabled === true) await fillMissingLevels(storage)

    let token: string | null = null
    if (patch.httpEnabled === true) token = (await tokenService(storage).ensure())?.token ?? null
    if (patch.httpEnabled === false) await getHttpSessions().closeAll('http transport turned off in the settings')

    const response = NextResponse.json({ settings: await readSettingsView(storage), token })
    if (token !== null) response.headers.set('Cache-Control', 'no-store')
    return response
  })
}
