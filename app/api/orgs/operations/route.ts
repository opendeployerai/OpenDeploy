import { NextResponse } from 'next/server'

import { withApiErrors } from '@/lib/api/errors'
import { getConfig } from '@/lib/config'
import { redact } from '@/lib/salesforce/redact'
import { getStorage } from '@/lib/storage'

export const runtime = 'nodejs'

/**
 * The current mode's Org_Operations, newest first (R12.3). Stored params and
 * results never hold secrets; they are redacted once more on the way out.
 */
export async function GET() {
  return withApiErrors(async () => {
    const operations = await getStorage().orgOperations.list(getConfig().orgSource)
    return NextResponse.json({ operations: redact(operations) })
  })
}
