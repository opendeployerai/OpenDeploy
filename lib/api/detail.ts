/**
 * Read options for routes that return Org_Details (org-metadata-cache design,
 * "API routes"): `?refresh=1` reads the org again (R3.6), and the collector
 * records each envelope so the route can add `detail: { readAt, stale,
 * refreshing, refreshError? }` (R2.4) and answer 200 with the Stored_Copy
 * when a read fails while one exists (R3.8, R7.1).
 */

import { createDetailCollector, type DetailCollector } from '../org-details/detail-meta'
import { wantsRefresh } from './errors'

export { withDetail } from '../org-details/detail-meta'

export type RouteDetailRead = { refresh: boolean; detail: DetailCollector }

export function routeDetailRead(request: Request): RouteDetailRead {
  return { refresh: wantsRefresh(request), detail: createDetailCollector() }
}
