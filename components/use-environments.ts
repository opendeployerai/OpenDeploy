'use client'

import useSWR from 'swr'
import type { EnvironmentWithStatus } from '@/lib/environments/registry'
import { fetchJson } from '@/lib/fetch-json'

export const ENVIRONMENTS_ENDPOINT = '/api/environments'
export const ENVIRONMENT_SETTINGS_PATH = '/settings/environments'

type EnvironmentsResponse = {
  environments: EnvironmentWithStatus[]
}

/**
 * Saved, active Environments in pipeline order, each with its availability.
 * `environments` is null until the first response arrives or when loading failed.
 */
export function useEnvironments() {
  const { data, error, isLoading } = useSWR<EnvironmentsResponse>(
    ENVIRONMENTS_ENDPOINT,
    fetchJson<EnvironmentsResponse>,
  )
  return {
    environments: data?.environments ?? null,
    error: error instanceof Error ? error.message : error ? 'Could not load environments.' : null,
    isLoading,
  }
}
