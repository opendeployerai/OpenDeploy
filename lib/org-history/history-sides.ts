/**
 * `historySides` for `compareChanges`, built the same way by the review
 * route, the change source route, and the MCP comparison tools (R11, R14.1).
 * Library code takes the tracker as a dependency; only these outer layers
 * resolve the process-wide one from `./service`, loaded on first use.
 */

import type { HistorySides, HistoryTracker } from '../salesforce/compare'

/** The process-wide Org_Tracker (`service.ts`), loaded lazily. */
export async function defaultHistoryTracker(): Promise<HistoryTracker> {
  return (await import('./service')).getOrgTracker()
}

/**
 * Pass no `sourceEnvId` when the source side comes from a provider (project
 * files). With `live`, both sides are retrieved and no tracker is loaded (R11.5).
 */
export async function historySidesFor(input: {
  sourceEnvId?: string | null
  targetEnvId: string
  live?: boolean
  tracker?: () => Promise<HistoryTracker>
}): Promise<HistorySides> {
  if (input.live) return { live: true }
  return {
    source: input.sourceEnvId ? { envId: input.sourceEnvId } : undefined,
    target: { envId: input.targetEnvId },
    tracker: await (input.tracker ?? defaultHistoryTracker)(),
  }
}

/** True for `?live=1` or `?live=true` ("Compare live", R11.5). */
export function liveFlag(value: string | null): boolean {
  return value === '1' || value === 'true'
}
