import { NextResponse } from 'next/server'
import { z } from 'zod'

import { jsonError, parseJsonBody, withApiErrors } from '@/lib/api/errors'
import { MAX_WINDOW_DAYS, MIN_WINDOW_DAYS, validateWindow } from '@/lib/changes/finder'
import { getStorage, type Settings } from '@/lib/storage'

export const runtime = 'nodejs'

const SettingsBody = z.object({
  // The range is checked below so a rejected value gets the rule and the kept value back.
  recentChangesWindowDays: z.unknown().optional(),
  /** "Show managed package components" (pipeline-project-ux-and-org-tracking R7.6). */
  showManagedComponents: z.boolean().optional(),
})

async function readSettings(): Promise<Settings> {
  const storage = getStorage()
  return {
    recentChangesWindowDays: await storage.settings.get('recentChangesWindowDays'),
    showManagedComponents: await storage.settings.get('showManagedComponents'),
  }
}

/** The Local_User's settings (Req 7.5). */
export async function GET() {
  return withApiErrors(async () => NextResponse.json({ settings: await readSettings() }))
}

/**
 * Updates the Recent_Changes_Window and the "Show managed package components" setting.
 * Window values outside 1–365 are rejected and every previous value is kept (Req 7.6).
 * A body with only `showManagedComponents` leaves the window as it is.
 */
export async function PUT(request: Request) {
  const body = await parseJsonBody(request, SettingsBody)
  if (!body.ok) return body.response
  return withApiErrors(async () => {
    const { recentChangesWindowDays, showManagedComponents } = body.value
    const windowGiven = recentChangesWindowDays !== undefined || showManagedComponents === undefined
    let days: number | null = null
    if (windowGiven) {
      const checked = validateWindow(recentChangesWindowDays)
      if (!checked.ok) {
        return jsonError(
          400,
          'invalid_window',
          `The recent changes window must be a whole number of days from ${MIN_WINDOW_DAYS} to ${MAX_WINDOW_DAYS}.`,
          { settings: await readSettings() },
        )
      }
      days = checked.days
    }
    const storage = getStorage()
    if (days !== null) await storage.settings.set('recentChangesWindowDays', days)
    if (showManagedComponents !== undefined) await storage.settings.set('showManagedComponents', showManagedComponents)
    return NextResponse.json({ settings: await readSettings() })
  })
}
