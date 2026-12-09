// The latest finished comparison of each deployment, for `get_change_diff`
// (R12.7, R12.8).
//
// `compare_deployment` runs the comparison as an Agent_Job. Its row keeps a
// small summary (at most 16 KB), which cannot hold the line differences, so
// the full result is kept here, in the process that ran it. Both transports
// serve a session from one process (stdio: the MCP process; HTTP: the
// Web_App), so a session reads the comparisons it started. A comparison made
// in another process, or before a restart, is not here, and the agent is told
// to call `compare_deployment` again.
//
// This module must stay free of `lib/api/*` and `next/*` (cli/build.test.ts).
import type { ChangeComparison } from '@/lib/salesforce/compare'

export type StoredComparison = {
  deploymentId: string
  /** The compare job that produced it. */
  jobId: string
  /** ISO 8601, when the comparison finished. */
  comparedAt: string
  /** The deployment's selection hash when the comparison started. */
  selectionHash: string
  comparisons: ChangeComparison[]
}

/** Comparisons kept per process; the oldest is dropped first. */
export const MAX_STORED_COMPARISONS = 50

const holder = globalThis as typeof globalThis & { __opendeployMcpComparisons?: Map<string, StoredComparison> }

function store(): Map<string, StoredComparison> {
  holder.__opendeployMcpComparisons ??= new Map()
  return holder.__opendeployMcpComparisons
}

/** Keeps `comparison` as the deployment's latest, replacing an earlier one. */
export function saveComparison(comparison: StoredComparison): void {
  const map = store()
  map.delete(comparison.deploymentId)
  map.set(comparison.deploymentId, comparison)
  while (map.size > MAX_STORED_COMPARISONS) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

/** The deployment's latest comparison in this process, or null. */
export function latestComparison(deploymentId: string): StoredComparison | null {
  return store().get(deploymentId) ?? null
}

/** Test helper: forget every stored comparison. */
export function clearComparisonsForTests(): void {
  store().clear()
}
