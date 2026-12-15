'use client'

import useSWR, { useSWRConfig } from 'swr'
import {
  DATA_PLANS_ENDPOINT,
  planEndpoint,
  plansRefreshInterval,
  requestDataJson,
} from '@/lib/data-migration/screen-view'
import type { MigrationPlan, PlanSummary } from '@/lib/data-migration/types'
import { usePolledSWR } from './use-polled-swr'

export type PlansResponse = { plans: PlanSummary[] }
export type PlanResponse = { plan: MigrationPlan }

export function fetchData<T>(url: string): Promise<T> {
  return requestDataJson<T>(url, {}, 'Could not load data from OpenDeployer.')
}

/**
 * The plan list (R1.1). There is no browser change-feed subscription, so the
 * list is read every 3 s while any plan's latest run is pending or running,
 * and again when the window gets focus.
 */
export function usePlans() {
  return usePolledSWR<PlansResponse>(DATA_PLANS_ENDPOINT, fetchData<PlansResponse>, plansRefreshInterval)
}

/** One Migration_Plan with its objects and options. `null` reads nothing. */
export function usePlan(id: string | null) {
  return useSWR<PlanResponse>(id ? planEndpoint(id) : null, fetchData<PlanResponse>)
}

/**
 * Reads the plan list again after a create, update, duplicate, delete, or run.
 * An open plan updates its own `usePlan` entry, so a deleted plan is not read again.
 */
export function useReloadPlans() {
  const { mutate } = useSWRConfig()
  return () => mutate(DATA_PLANS_ENDPOINT)
}
