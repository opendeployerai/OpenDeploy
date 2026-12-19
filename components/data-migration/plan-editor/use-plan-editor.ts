'use client'

import useSWR, { useSWRConfig } from 'swr'
import { useOrgDetail, type WithDetail } from '@/components/use-org-detail'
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

/**
 * The objects that can be added to a saved plan (R2.1), with the older
 * Read_Time of the two orgs' Object_Lists and a Refresh (org-metadata-cache R3.1, R7.4).
 */
export function useOfferedObjects(planId: string, sourceEnvId: string, targetEnvId: string) {
  // The route reads the plan's Environments; they are in the key too so a change of basics reads the list again.
  const key = `${offeredObjectsEndpoint(planId)}&${new URLSearchParams({ source: sourceEnvId, target: targetEnvId }).toString()}`
  // `fetchView` throws an ApiRequestError, so a failed first read can show the CLI error title and install link.
  return useOrgDetail<{ objects: SObjectSummary[] } & WithDetail>(
    key,
    { revalidateOnFocus: false, fetcher: fetchView },
    'Could not read the objects of both orgs.',
  )
}

/**
 * One object's field selection in both orgs (R2.3), with a Refresh that reads
 * its describe again in both orgs (org-metadata-cache R3.2). Describes are
 * slow, so they are not read again on focus.
 */
export function useDescribe(sourceEnvId: string, targetEnvId: string, object: string) {
  return useOrgDetail<FieldSelectionView & WithDetail>(
    describeEndpoint(sourceEnvId, targetEnvId, object),
    { revalidateOnFocus: false, fetcher: fetchView },
    `Could not read the fields of ${object}.`,
  )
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
