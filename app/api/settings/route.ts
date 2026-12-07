import { NextResponse } from 'next/server'
import { z } from 'zod'

import { jsonError, parseJsonBody, withApiErrors } from '@/lib/api/errors'
import { MAX_WINDOW_DAYS, MIN_WINDOW_DAYS, validateWindow } from '@/lib/changes/finder'
import { getStorage, type Settings } from '@/lib/storage'

export const runtime = 'nodejs'

const SettingsBody = z.object({
  // The range is checked below so a rejected value gets the rule and the kept value back.
  recentChangesWindowDays: z.unknown(),
})

async function readSettings(): Promise<Settings> {
  return { recentChangesWindowDays: await getStorage().settings.get('recentChangesWindowDays') }
}

/** The Local_User's settings (Req 7.5). */
export async function GET() {
  return withApiErrors(async () => NextResponse.json({ settings: await readSettings() }))
}

/** Updates the Recent_Changes_Window. Values outside 1–365 are rejected and the previous one is kept (Req 7.6). */
export async function PUT(request: Request) {
  const body = await parseJsonBody(request, SettingsBody)
  if (!body.ok) return body.response
  return withApiErrors(async () => {
    const checked = validateWindow(body.value.recentChangesWindowDays)
    if (!checked.ok) {
      return jsonError(
        400,
        'invalid_window',
        `The recent changes window must be a whole number of days from ${MIN_WINDOW_DAYS} to ${MAX_WINDOW_DAYS}.`,
        { settings: await readSettings() },
      )
    }
    await getStorage().settings.set('recentChangesWindowDays', checked.days)
    return NextResponse.json({ settings: await readSettings() })
  })
}
