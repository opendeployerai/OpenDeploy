'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'
import useSWR from 'swr'
import {
  APPROVALS_LIST_ENDPOINT,
  APPROVALS_REFRESH_MS,
  APPROVAL_KIND_LABEL,
  APPROVAL_STATUS_LABEL,
  COUNTDOWN_TICK_MS,
  countdownText,
  requestedByText,
  sortApprovals,
} from '@/lib/approvals/screen'
import type { ApprovalView } from '@/lib/approvals/view'
import { requestJson } from '@/lib/environments/settings-view'

const DASHBOARD_PATH = '/dashboard'

type ListResponse = { approvals: ApprovalView[] }

function fetchList(url: string): Promise<ListResponse> {
  return requestJson<ListResponse>(url, { cache: 'no-store' }, 'Could not load the approval requests.')
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

/** The current time, re-read every second so the countdowns move. */
export function useNow(tickMs: number = COUNTDOWN_TICK_MS): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), tickMs)
    return () => clearInterval(timer)
  }, [tickMs])
  return now
}

export function formatRequestTime(iso: string): string {
  const time = Date.parse(iso)
  return Number.isNaN(time) ? iso : new Date(time).toLocaleString()
}

/**
 * The Approvals_Inbox (R25.2): pending requests first, with the target, kind,
 * Client_Identity, request time, and time left before expiry. Each row opens
 * the request's detail screen.
 */
export function ApprovalsInbox() {
  const { data, error, isLoading } = useSWR<ListResponse>(APPROVALS_LIST_ENDPOINT, fetchList, {
    refreshInterval: APPROVALS_REFRESH_MS,
    revalidateOnFocus: true,
  })
  const now = useNow()
  const items = data ? sortApprovals(data.approvals) : []
  const pendingCount = items.filter((item) => item.status === 'pending').length

  return (
    <div className="flex min-h-screen flex-col">
      <header className="border-b">
        <div className="mx-auto flex w-full max-w-5xl flex-col gap-3 px-6 py-6 md:px-10">
          <Link
            href={DASHBOARD_PATH}
            className="w-fit text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
          >
            ← All deployments
          </Link>
          <div className="flex flex-col gap-1">
            <h1 className="text-xl font-semibold tracking-tight">Approvals</h1>
            <p className="text-sm text-muted-foreground">
              Production changes an agent asked to run. Open one to review it and approve or reject it.
            </p>
          </div>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-4 px-6 py-8 md:px-10">
        {error ? (
          <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm text-destructive">
            {errorMessage(error, 'Could not load the approval requests.')}
          </p>
        ) : null}
        {isLoading && !data ? <p className="text-sm text-muted-foreground">Loading approval requests…</p> : null}
        {data ? (
          <p className="text-sm text-muted-foreground">
            {pendingCount === 0
              ? 'Nothing is waiting for your approval.'
              : pendingCount === 1
                ? '1 request is waiting for your approval.'
                : `${pendingCount} requests are waiting for your approval.`}
          </p>
        ) : null}
        {items.length > 0 ? (
          <div className="overflow-x-auto rounded-lg border">
            <table className="w-full text-sm">
              <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
                <tr>
                  <th scope="col" className="px-4 py-2 font-medium">Target</th>
                  <th scope="col" className="px-4 py-2 font-medium">Kind</th>
                  <th scope="col" className="px-4 py-2 font-medium">Requested by</th>
                  <th scope="col" className="px-4 py-2 font-medium">Requested</th>
                  <th scope="col" className="px-4 py-2 font-medium">Expiry</th>
                </tr>
              </thead>
              <tbody>
                {items.map((item) => (
                  <tr key={item.id} className="border-t">
                    <td className="px-4 py-2">
                      <Link href={item.address} className="font-medium underline-offset-4 hover:underline">
                        {item.targetLabel}
                      </Link>
                      {item.deploymentName ? (
                        <span className="block text-xs text-muted-foreground">{item.deploymentName}</span>
                      ) : null}
                    </td>
                    <td className="px-4 py-2">{APPROVAL_KIND_LABEL[item.kind]}</td>
                    <td className="px-4 py-2">{requestedByText(item.requestedBy)}</td>
                    <td className="px-4 py-2">
                      <time dateTime={item.requestedAt}>{formatRequestTime(item.requestedAt)}</time>
                    </td>
                    <td className="px-4 py-2">
                      {item.status === 'pending' ? (
                        <span aria-live="off">{countdownText(item.expiresAt, now)}</span>
                      ) : (
                        <span className="text-muted-foreground">{APPROVAL_STATUS_LABEL[item.status]}</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
      </main>
    </div>
  )
}
