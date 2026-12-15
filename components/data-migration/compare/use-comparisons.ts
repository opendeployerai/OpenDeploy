'use client'

import useSWR from 'swr'
import {
  comparisonEndpoint,
  comparisonRefreshInterval,
  comparisonsRefreshInterval,
  describeEndpoint,
  DIFFERENCES_PAGE_SIZE,
  offeredObjectsEndpoint,
} from '@/lib/data-migration/compare-view'
import { DATA_COMPARISONS_ENDPOINT } from '@/lib/data-migration/screen-view'
import type { SObjectSummary } from '@/lib/data-migration/describe'
import type { FieldSelectionView } from '@/lib/data-migration/service'
import type { ComparisonView } from '@/lib/data-migration/service-comparisons'
import type { DataComparison } from '@/lib/data-migration/types'
import { fetchData } from '../use-data-migration'
import { usePolledSWR } from '../use-polled-swr'

export type ComparisonsResponse = { comparisons: DataComparison[] }

/** Recent Data_Comparisons, newest first, read every 2 s while one is pending or running. */
export function useComparisons() {
  return usePolledSWR<ComparisonsResponse>(
    DATA_COMPARISONS_ENDPOINT,
    fetchData<ComparisonsResponse>,
    comparisonsRefreshInterval,
  )
}

/**
 * One Data_Comparison with its counts and one page of differences of `object`
 * (R15.12). Read every 2 s while it is pending or running. `null` reads nothing.
 */
export function useComparison(id: string | null, object: string | null, offset: number) {
  return usePolledSWR<ComparisonView>(
    id ? comparisonEndpoint(id, { object, offset, limit: DIFFERENCES_PAGE_SIZE }) : null,
    fetchData<ComparisonView>,
    comparisonRefreshInterval,
    { keepPreviousData: true },
  )
}

/** Objects in both orgs that can be compared. Reads nothing until both Environments are chosen. */
export function useOfferedObjects(sourceEnvId: string, targetEnvId: string) {
  const ready = sourceEnvId !== '' && targetEnvId !== '' && sourceEnvId !== targetEnvId
  return useSWR<{ objects: SObjectSummary[] }>(
    ready ? offeredObjectsEndpoint(sourceEnvId, targetEnvId) : null,
    fetchData<{ objects: SObjectSummary[] }>,
  )
}

/** One object's fields in both orgs. Reads nothing until the Environments and the object are chosen. */
export function useDescribe(sourceEnvId: string, targetEnvId: string, object: string) {
  const ready = sourceEnvId !== '' && targetEnvId !== '' && object !== ''
  return useSWR<FieldSelectionView>(
    ready ? describeEndpoint(sourceEnvId, targetEnvId, object) : null,
    fetchData<FieldSelectionView>,
  )
}
