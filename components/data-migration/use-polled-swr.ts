'use client'

import { useState } from 'react'
import useSWR, { type Fetcher, type SWRConfiguration } from 'swr'

/**
 * `useSWR` whose polling follows the data it has read.
 *
 * SWR 2.x calls a function `refreshInterval` only when its polling effect
 * starts (on mount or a key change, before any data, so the function returns
 * 0) and after each poll it scheduled itself. When that first call returns 0,
 * polling never begins: a run, retry, rollback, or comparison started from the
 * screen stayed "Running" until the page was reloaded. This hook passes a
 * number instead, worked out from the latest data on each render, so SWR
 * restarts its timer whenever the interval changes.
 */
export function usePolledSWR<T>(
  key: string | null,
  fetcher: Fetcher<T, string>,
  intervalOf: (data: T | undefined) => number,
  options?: Omit<SWRConfiguration<T>, 'refreshInterval'>,
) {
  const [pollMs, setPollMs] = useState(0)
  const query = useSWR<T>(key, fetcher, { ...options, refreshInterval: pollMs })
  const next = intervalOf(query.data)
  // Adjusting state while rendering, from data of this render (React's "storing information from previous renders").
  if (next !== pollMs) setPollMs(next)
  return query
}
