import type { OrgChange } from '../salesforce/gateway'
import { isSupportedMetadataType } from '../salesforce/metadata-types'

const DAY_MS = 24 * 60 * 60 * 1000

/**
 * The Changes whose type is supported and whose last modified time lies in
 * `[now - windowDays, now]`, in input order (Req 7.2, 7.4). Records with an
 * unparseable date are dropped.
 */
export function filterRecent(items: readonly OrgChange[], windowDays: number, now: Date): OrgChange[] {
  const end = now.getTime()
  const start = end - windowDays * DAY_MS
  return items.filter((item) => {
    if (!isSupportedMetadataType(item.type)) return false
    const time = Date.parse(item.lastModified)
    return Number.isFinite(time) && time >= start && time <= end
  })
}
