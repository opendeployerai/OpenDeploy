'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { useSyncExternalStore } from 'react'
import useSWR from 'swr'
import { FolderSearch, LayoutDashboard, Rocket, Settings, ShieldCheck, Sparkles, type LucideIcon } from 'lucide-react'
import { useAssistantPanel } from '@/components/assistant-panel'
import { APPROVALS_REFRESH_MS, PENDING_COUNT_ENDPOINT, pendingBadgeText } from '@/lib/approvals/screen'
import { requestJson } from '@/lib/environments/settings-view'
import { isNavItemActive, NAV_ITEMS, type NavSection } from '@/lib/navigation'
import { cn } from '@/lib/utils'

const ICONS: Record<NavSection, LucideIcon> = {
  dashboard: LayoutDashboard,
  projects: FolderSearch,
  deployments: Rocket,
  approvals: ShieldCheck,
  settings: Settings,
}

type CountResponse = { pending: number }

function fetchCount(url: string): Promise<CountResponse> {
  return requestJson<CountResponse>(url, { cache: 'no-store' }, 'Could not load the pending approvals.')
}

const noSubscribe = () => () => {}
const readIsDesktop = () =>
  (window as { opendeployDesktop?: { isDesktop?: boolean } }).opendeployDesktop?.isDesktop === true

/**
 * True inside the desktop app, whose window title already shows the product name.
 * The preload sets the flag before the page runs and it never changes; the server render reads false.
 */
function useIsDesktop(): boolean {
  return useSyncExternalStore(noSubscribe, readIsDesktop, () => false)
}

/**
 * The workspace sidebar: one link per section, the current one highlighted,
 * with the pending approvals count (R25.1) and the assistant toggle.
 */
export function AppSidebar() {
  const pathname = usePathname() ?? ''
  const isDesktop = useIsDesktop()
  const assistant = useAssistantPanel()
  const { data } = useSWR<CountResponse>(PENDING_COUNT_ENDPOINT, fetchCount, {
    refreshInterval: APPROVALS_REFRESH_MS,
    revalidateOnFocus: true,
    focusThrottleInterval: 0,
  })
  const pendingBadge = pendingBadgeText(data?.pending)

  return (
    <aside className="sticky top-0 flex h-screen w-52 shrink-0 flex-col gap-4 border-r border-sidebar-border bg-sidebar px-3 py-4 text-sidebar-foreground">
      {isDesktop ? null : (
        <Link href="/dashboard" className="flex items-center gap-2 px-3 text-sm font-semibold tracking-tight">
          <Rocket aria-hidden className="size-4 text-primary" />
          OpenDeploy
        </Link>
      )}
      <nav aria-label="Main" className="flex flex-col gap-1">
        {NAV_ITEMS.map((item) => {
          const Icon = ICONS[item.section]
          const active = isNavItemActive(item, pathname)
          return (
            <Link
              key={item.section}
              href={item.href}
              aria-current={active ? 'page' : undefined}
              className={cn(
                'flex items-center gap-3 rounded-lg px-3 py-2 text-sm transition-colors',
                active
                  ? 'bg-sidebar-accent font-medium text-sidebar-accent-foreground'
                  : 'text-muted-foreground hover:bg-sidebar-accent/60 hover:text-sidebar-foreground',
              )}
            >
              <Icon aria-hidden className="size-4 shrink-0" />
              <span className="flex-1">{item.label}</span>
              {item.section === 'approvals' && pendingBadge ? (
                <span
                  data-testid="approvals-badge"
                  aria-label={`${data?.pending} pending`}
                  className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-amber-500 px-1.5 text-xs font-semibold text-white"
                >
                  {pendingBadge}
                </span>
              ) : null}
            </Link>
          )
        })}
      </nav>
      {assistant.enabled ? (
        <button
          type="button"
          onClick={assistant.toggle}
          aria-expanded={assistant.open}
          className="mt-auto flex items-center gap-3 rounded-lg px-3 py-2 text-left text-sm text-muted-foreground transition-colors hover:bg-sidebar-accent/60 hover:text-sidebar-foreground"
        >
          <Sparkles aria-hidden className="size-4 shrink-0" />
          Ask AI
        </button>
      ) : null}
    </aside>
  )
}
