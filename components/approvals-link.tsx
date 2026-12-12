'use client'

import Link from 'next/link'
import useSWR from 'swr'
import { ShieldCheck } from 'lucide-react'
import { buttonVariants } from '@/components/ui/button'
import {
  APPROVALS_PATH,
  APPROVALS_REFRESH_MS,
  PENDING_COUNT_ENDPOINT,
  approvalsLinkLabel,
  pendingBadgeText,
} from '@/lib/approvals/screen'
import { requestJson } from '@/lib/environments/settings-view'

type CountResponse = { pending: number }

function fetchCount(url: string): Promise<CountResponse> {
  return requestJson<CountResponse>(url, { cache: 'no-store' }, 'Could not load the pending approvals.')
}

/**
 * Header link to the Approvals_Inbox with a badge of pending requests (R25.1).
 * The count is fetched on mount, every 10 s, and when the window regains
 * focus. A failed fetch shows the link without a badge.
 */
export function ApprovalsLink() {
  const { data } = useSWR<CountResponse>(PENDING_COUNT_ENDPOINT, fetchCount, {
    refreshInterval: APPROVALS_REFRESH_MS,
    revalidateOnFocus: true,
    focusThrottleInterval: 0,
  })
  const count = data?.pending
  const badge = pendingBadgeText(count)
  return (
    <Link href={APPROVALS_PATH} aria-label={approvalsLinkLabel(count)} className={buttonVariants({ variant: 'outline' })}>
      <ShieldCheck aria-hidden />
      Approvals
      {badge ? (
        <span
          aria-hidden
          data-testid="approvals-badge"
          className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-amber-500 px-1.5 text-xs font-semibold text-white"
        >
          {badge}
        </span>
      ) : null}
    </Link>
  )
}
