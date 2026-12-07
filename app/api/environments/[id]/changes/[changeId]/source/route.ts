import { NextResponse } from 'next/server'

import { jsonError, withApiErrors } from '@/lib/api/errors'
import { getConfig } from '@/lib/config'
import { parseChangeId } from '@/lib/salesforce/args'
import { compareChanges } from '@/lib/salesforce/compare'
import { redactText } from '@/lib/salesforce/redact'
import { getStorage } from '@/lib/storage'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string; changeId: string }>
}

/** Change ids may arrive still percent-encoded (`%2F`, `%3A`); valid ids never contain `%`. */
function decodeChangeId(raw: string): string {
  if (!raw.includes('%')) return raw
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

/**
 * The current source and target versions of one Change, retrieved through the
 * Org_Gateway and compared file by file: `{ comparison, mode }`. Version history
 * is not available from the Salesforce CLI (Req 8.5). `?target=` is the target
 * Environment id.
 */
export async function GET(request: Request, { params }: RouteContext) {
  const { id, changeId: rawChangeId } = await params
  const changeId = decodeChangeId(rawChangeId)
  if (!parseChangeId(changeId)) {
    return jsonError(400, 'invalid_change_id', 'The change id must look like Type:FullName.')
  }

  const targetId = new URL(request.url).searchParams.get('target')
  if (!targetId || targetId === id) {
    return jsonError(400, 'invalid_target', 'Choose a valid target environment.')
  }

  return withApiErrors(async () => {
    const storage = getStorage()
    const [source, target] = await Promise.all([storage.environments.get(id), storage.environments.get(targetId)])
    if (!source) return jsonError(404, 'environment_not_found', 'The source environment does not exist.')
    if (!target) return jsonError(404, 'environment_not_found', 'The target environment does not exist.')

    const [comparison] = await compareChanges({
      sourceOrg: source.username,
      targetOrg: target.username,
      changeIds: [changeId],
    })
    return NextResponse.json({
      mode: getConfig().orgSource,
      comparison:
        comparison.status === 'could-not-compare'
          ? { ...comparison, message: redactText(comparison.message) }
          : comparison,
    })
  })
}
