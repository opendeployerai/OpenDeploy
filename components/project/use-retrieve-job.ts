'use client'

import { useCallback, useEffect, useReducer, useRef } from 'react'
import { usePolledSWR } from '@/components/use-polled-swr'
import { ApiRequestError, requestJson } from '@/lib/environments/settings-view'
import type { RetrieveJobView } from '@/lib/projects/retrieve-job-view'
import {
  IDLE_RETRIEVE_STATUS,
  jobPollInterval,
  retrieveStatusReducer,
  type RetrieveStatusState,
} from '@/lib/projects/retrieve-status'

type RetrieveJobResponse = { job: RetrieveJobView }

const fetchJob = (url: string) => requestJson<RetrieveJobResponse>(url, {}, 'Could not check the retrieve.')

export type UseRetrieveJob = {
  state: RetrieveStatusState
  /** True while the last poll failed for a reason other than 404; the banner shows "Checking the retrieve…". */
  checkFailed: boolean
  start: (job: RetrieveJobView) => void
  dismiss: () => void
}

/**
 * Follows one Retrieve_Job: polls `GET /api/projects/[id]/retrieve/[jobId]`
 * every 2 s while it runs (R1.3), stops on a 404 (R1.10), and calls
 * `onFinished` once when the job leaves `running` (R1.7).
 */
export function useRetrieveJob(projectId: string, onFinished?: (job: RetrieveJobView) => void): UseRetrieveJob {
  const [state, dispatch] = useReducer(retrieveStatusReducer, IDLE_RETRIEVE_STATUS)

  const runningId = state.kind === 'running' ? state.job.id : null
  const key = runningId
    ? `/api/projects/${encodeURIComponent(projectId)}/retrieve/${encodeURIComponent(runningId)}`
    : null
  const interval = jobPollInterval(state)
  const query = usePolledSWR<RetrieveJobResponse>(key, fetchJob, () => interval, {
    revalidateOnFocus: false,
    shouldRetryOnError: false,
  })

  useEffect(() => {
    if (query.data?.job) dispatch({ type: 'polled', job: query.data.job })
  }, [query.data])

  const notFound = query.error instanceof ApiRequestError && query.error.status === 404
  useEffect(() => {
    if (notFound) dispatch({ type: 'not_found' })
  }, [notFound])

  const onFinishedRef = useRef(onFinished)
  useEffect(() => {
    onFinishedRef.current = onFinished
  }, [onFinished])
  const reported = useRef<string | null>(null)
  useEffect(() => {
    if (state.kind !== 'succeeded' && state.kind !== 'failed') return
    if (reported.current === state.job.id) return
    reported.current = state.job.id
    onFinishedRef.current?.(state.job)
  }, [state])

  const start = useCallback((job: RetrieveJobView) => {
    reported.current = null
    dispatch({ type: 'started', job })
  }, [])
  const dismiss = useCallback(() => dispatch({ type: 'dismissed' }), [])

  return { state, checkFailed: key !== null && query.error !== undefined && !notFound, start, dismiss }
}
