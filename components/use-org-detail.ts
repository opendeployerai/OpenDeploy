'use client'

import { useState } from 'react'
import useSWR, { type KeyedMutator, type SWRConfiguration } from 'swr'
import { fetchJson } from '@/lib/fetch-json'
import type { DetailMeta } from '@/lib/org-details/detail-meta'
import { detailViewState, withRefreshParam, type DetailView } from '@/lib/org-details/view-state'

/** A route response that carries an Org_Detail's `detail` metadata. */
export type WithDetail = { detail?: DetailMeta }

function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

/** The parts of an SWR response the Refresh control reads. */
export type DetailQuery<T> = {
  data: T | undefined
  error: unknown
  isValidating: boolean
  mutate: KeyedMutator<T>
}

/**
 * The state of a Refresh started by the Local_User: whether it is running and
 * the value its last attempt threw. `run(read)` clears the failure when `read`
 * succeeds; a request of `query` that finishes without an error clears it too
 * (R7.5). For Org_Details that sit inside a larger response, such as the Dev
 * Hub view's quota and scratch org list.
 */
export function useRefreshRun(query: { isValidating: boolean; error: unknown }, fallbackError: string) {
  const [refreshing, setRefreshing] = useState(false)
  const [failure, setFailure] = useState<unknown>(null)
  const [wasValidating, setWasValidating] = useState(query.isValidating)
  // Adjusting state while rendering: a request that just finished without an error clears a failed Refresh.
  if (wasValidating !== query.isValidating) {
    setWasValidating(query.isValidating)
    if (!query.isValidating && query.error === undefined && failure !== null) setFailure(null)
  }

  async function run(read: () => Promise<void>): Promise<void> {
    setRefreshing(true)
    try {
      await read()
      setFailure(null)
    } catch (caught) {
      setFailure(caught ?? new Error(fallbackError))
    } finally {
      setRefreshing(false)
    }
  }

  return { refreshing, failure, run }
}

/**
 * The Refresh control and screen state of an Org_Detail that another SWR hook
 * reads, such as `usePolledSWR` for a list that polls while something runs
 * (org-metadata-cache design, "Screen state and controls").
 *
 * - `refresh()` requests `key` with `?refresh=1` and replaces the data with
 *   the result (R3.6). While it runs, `view` reports `refreshing` and the data
 *   stays on screen (R3.7). A failure is shown next to the Refresh control and
 *   the data is kept (R3.8).
 * - The route's `detail.refreshError` (a Stored_Copy returned after a failed
 *   read) is shown the same way as a failed request.
 * - A later request that finishes without an error clears the failure notice
 *   (R7.5).
 */
export function useOrgDetailStatus<T extends WithDetail>(
  key: string | null,
  query: DetailQuery<T>,
  fetcher: (url: string) => Promise<T>,
  fallbackError = 'Could not load org details.',
) {
  const { refreshing, failure: refreshFailure, run } = useRefreshRun(query, fallbackError)

  async function refresh(): Promise<void> {
    if (key === null) return
    await run(async () => {
      await query.mutate(await fetcher(withRefreshParam(key)), { revalidate: false })
    })
  }

  const detail = query.data?.detail ?? null
  // The thrown value behind the shown failure, for screens that read more than its message.
  const failure: unknown = refreshFailure ?? query.error ?? null
  const requestError = failure === null ? null : messageOf(failure, fallbackError)
  const error = requestError ?? detail?.refreshError?.message ?? null
  const view: DetailView = detailViewState({
    hasData: query.data !== undefined,
    readAt: detail?.readAt ?? null,
    refreshing,
    error,
    // SWR keeps `error` while it retries a failed request; a Refresh after a failure is a retry too.
    retrying: error !== null && (refreshing || (query.isValidating && query.error !== undefined)),
  })

  return { detail, view, failure, refresh }
}

/**
 * Reads an Org_Detail route and works out what the screen shows (org-metadata-cache
 * design, "Screen state and controls"). `keepPreviousData` keeps the last
 * response on screen across key changes and failed requests (R7.1); the
 * Refresh control behaves as `useOrgDetailStatus` describes.
 */
export type OrgDetailOptions<T> = Omit<SWRConfiguration<T>, 'keepPreviousData' | 'fetcher'> & {
  /** Reads the route, for both the request and `refresh()`. Defaults to `fetchJson`. */
  fetcher?: (url: string) => Promise<T>
}

export function useOrgDetail<T extends WithDetail>(
  key: string | null,
  options?: OrgDetailOptions<T>,
  fallbackError = 'Could not load org details.',
) {
  const { fetcher = fetchJson<T>, ...swrOptions } = options ?? {}
  const query = useSWR<T>(key, fetcher, { ...swrOptions, keepPreviousData: true })
  const status = useOrgDetailStatus<T>(key, query, fetcher, fallbackError)

  return {
    data: query.data,
    ...status,
    mutate: query.mutate,
    isLoading: query.isLoading,
    isValidating: query.isValidating,
    /** The last request's error, without a failed Refresh (see `failure`). */
    error: query.error as unknown,
  }
}
