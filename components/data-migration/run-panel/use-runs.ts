'use client'

import { planRunsEndpoint, requestDataJson } from '@/lib/data-migration/screen-view'
import {
  runEndpoint,
  runRefreshInterval,
  runsRefreshInterval,
  type RunView,
} from '@/lib/data-migration/run-panel-view'
import type { MigrationRun } from '@/lib/data-migration/types'
import { usePolledSWR } from '../use-polled-swr'

export type PlanRunsResponse = { runs: MigrationRun[] }

function fetchJson<T>(url: string): Promise<T> {
  return requestDataJson<T>(url, {}, 'Could not load data from OpenDeployer.')
}

/**
 * Runs of one plan, newest first. There is no browser change feed, so the
 * list is read every 3 s while any of its runs is pending or running.
 */
export function usePlanRuns(planId: string) {
  return usePolledSWR<PlanRunsResponse>(planRunsEndpoint(planId), fetchJson<PlanRunsResponse>, runsRefreshInterval)
}

/** One run with its Run_Steps and children, read every 3 s while it or a child is active (R10.1). */
export function useRun(runId: string | null) {
  return usePolledSWR<RunView>(runId ? runEndpoint(runId) : null, fetchJson<RunView>, runRefreshInterval)
}
