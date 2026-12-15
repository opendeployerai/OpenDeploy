'use client'

import { useRef } from 'react'
import useSWR, { useSWRConfig } from 'swr'
import type { devHubViewJson } from '@/lib/api/org-lifecycle-errors'
import type { OrgsWithStatus } from '@/lib/environments/registry'
import type { LoginState } from '@/lib/orgs/login'
import {
  ORG_OPERATIONS_ENDPOINT,
  operationEndpoint,
  operationRefreshInterval,
  operationsRefreshInterval,
  type OrgOperationJson,
} from '@/lib/orgs/operations-view'
import {
  DEV_HUB_ENDPOINT,
  ENVIRONMENTS_ENDPOINT,
  LOGIN_ENDPOINT,
  LOGIN_POLL_MS,
  ORGS_ENDPOINT,
} from '@/lib/orgs/screen-view'
import { fetchApi } from './shared'

/** The Dev Hub view as `GET /api/orgs/dev-hub` sends it. */
export type DevHubViewJson = ReturnType<typeof devHubViewJson>

/** Authorized_Orgs and saved Environments (`GET /api/orgs`). */
export function useOrgs() {
  return useSWR<OrgsWithStatus>(ORGS_ENDPOINT, fetchApi<OrgsWithStatus>)
}

/** The Dev Hub view, shared by the Connected orgs and Scratch orgs sections. */
export function useDevHub() {
  return useSWR<DevHubViewJson>(DEV_HUB_ENDPOINT, fetchApi<DevHubViewJson>)
}

/**
 * Reloads everything a change to the Authorized_Orgs touches: the org list
 * (read again from the CLI), the Environments, and the Dev Hub view.
 */
export function useReloadOrgs() {
  const { mutate } = useSWRConfig()
  return async function reloadOrgs({ refresh = false }: { refresh?: boolean } = {}) {
    if (refresh) {
      const fresh = await fetchApi<OrgsWithStatus>(`${ORGS_ENDPOINT}?refresh=1`)
      await mutate(ORGS_ENDPOINT, fresh, { revalidate: false })
    } else {
      await mutate(ORGS_ENDPOINT)
    }
    await Promise.all([mutate(ENVIRONMENTS_ENDPOINT), mutate(DEV_HUB_ENDPOINT)])
  }
}

/**
 * The Login_Request state (`GET /api/orgs/login`), read every 2 s while it is
 * waiting (R1.7). When a waiting request ends in success, the org list is
 * reloaded so the new org appears (R1.12).
 */
export function useLoginState() {
  const reloadOrgs = useReloadOrgs()
  const handledSuccess = useRef<string | null>(null)
  return useSWR<LoginState>(LOGIN_ENDPOINT, fetchApi<LoginState>, {
    refreshInterval: (data) => (data?.state === 'waiting' ? LOGIN_POLL_MS : 0),
    onSuccess: (data) => {
      // The server re-read `sf org list` on success (R1.11), so a plain reload shows the new org.
      if (data.state !== 'succeeded' || handledSuccess.current === data.id) return
      handledSuccess.current = data.id
      void reloadOrgs().catch(() => {})
    },
  })
}

export type OrgOperationsJson = { operations: OrgOperationJson[] }
export type OrgOperationResponse = { operation: OrgOperationJson }

/** Org_Operations, newest first (R12.3), read every 3 s while any is active. */
export function useOrgOperations() {
  return useSWR<OrgOperationsJson>(ORG_OPERATIONS_ENDPOINT, fetchApi<OrgOperationsJson>, {
    refreshInterval: operationsRefreshInterval,
  })
}

/** One Org_Operation, read every 3 s until it reaches a Final_Status. `null` reads nothing. */
export function useOrgOperation(id: string | null) {
  return useSWR<OrgOperationResponse>(id ? operationEndpoint(id) : null, fetchApi<OrgOperationResponse>, {
    refreshInterval: operationRefreshInterval,
  })
}

/** Reads every Org_Operation key again: the list and any open operation. */
export function useReloadOperations() {
  const { mutate } = useSWRConfig()
  return () => mutate((key) => typeof key === 'string' && key.startsWith(ORG_OPERATIONS_ENDPOINT))
}
