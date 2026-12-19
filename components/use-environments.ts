'use client'

import type { EnvironmentWithStatus } from '@/lib/environments/registry'
import { useOrgDetail, type WithDetail } from './use-org-detail'

export const ENVIRONMENTS_ENDPOINT = '/api/environments'
export const ENVIRONMENT_SETTINGS_PATH = '/settings/environments'

const LOAD_ERROR = 'Could not load environments.'

type EnvironmentsResponse = WithDetail & {
  environments: EnvironmentWithStatus[]
}

/**
 * Saved, active Environments in pipeline order, each with its availability,
 * and the Org_List's screen state (org-metadata-cache R3.3, R7.4).
 *
 * `environments` is null until the first response arrives, and stays at the
 * last response when a later request fails (R7.1). `error` is set only when
 * there is nothing to show (R7.3); a failure with environments on screen is in
 * `view` as `ready-with-warning`. `view` and `refresh` feed `OrgDetailStatus`.
 */
export function useEnvironments() {
  const { data, view, refresh, isLoading } = useOrgDetail<EnvironmentsResponse>(
    ENVIRONMENTS_ENDPOINT,
    undefined,
    LOAD_ERROR,
  )
  return {
    environments: data?.environments ?? null,
    error: view.kind === 'error' ? view.message : null,
    view,
    refresh,
    isLoading,
  }
}
