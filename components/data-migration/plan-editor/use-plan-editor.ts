'use client'

import useSWR, { useSWRConfig } from 'swr'
import {
  describeEndpoint,
  loadOrderEndpoint,
  offeredObjectsEndpoint,
  type FieldSelectionView,
  type LoadOrderView,
  type SObjectSummary,
} from '@/lib/data-migration/plan-editor-view'
import { requestDataJson } from '@/lib/data-migration/screen-view'

function fetchView<T>(url: string): Promise<T> {
  return requestDataJson<T>(url, {}, 'Could not read the org metadata.')
}

/** The objects that can be added to a saved plan (R2.1). Read once per plan and Environment pair. */
export function useOfferedObjects(planId: string, sourceEnvId: string, targetEnvId: string) {
  // The Environments are part of the key so a change of basics reads the list again.
  return useSWR<{ objects: SObjectSummary[] }>(
    [offeredObjectsEndpoint(planId), sourceEnvId, targetEnvId],
    ([url]: [string]) => fetchView<{ objects: SObjectSummary[] }>(url),
    { revalidateOnFocus: false },
  )
}

/** One object's field selection in both orgs (R2.3). Describes are slow, so they are not read again on focus. */
export function useDescribe(sourceEnvId: string, targetEnvId: string, object: string) {
  return useSWR<FieldSelectionView>(describeEndpoint(sourceEnvId, targetEnvId, object), fetchView<FieldSelectionView>, {
    revalidateOnFocus: false,
  })
}

/** Reads a describe into the shared cache and returns it, for adding a new Plan_Object. */
export function useLoadDescribe() {
  const { mutate } = useSWRConfig()
  return async (sourceEnvId: string, targetEnvId: string, object: string): Promise<FieldSelectionView> => {
    const url = describeEndpoint(sourceEnvId, targetEnvId, object)
    const view = await fetchView<FieldSelectionView>(url)
    await mutate(url, view, { revalidate: false })
    return view
  }
}

/** The saved plan's Load_Order (R3.5). `version` (the plan's `updatedAt`) reads it again after each save. */
export function useLoadOrder(planId: string, version: string, enabled: boolean) {
  return useSWR<LoadOrderView>(
    enabled ? [loadOrderEndpoint(planId), version] : null,
    ([url]: [string]) => fetchView<LoadOrderView>(url),
    { revalidateOnFocus: false },
  )
}
