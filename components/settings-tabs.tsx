'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { cn } from '@/lib/utils'

const TABS = [
  { href: '/settings/environments', label: 'Environments' },
  { href: '/settings/agent', label: 'Agent access' },
] as const

/** Tabs for the Settings section; `/settings/agent/activity` belongs to Agent access. */
export function SettingsTabs() {
  const pathname = usePathname() ?? ''
  return (
    <nav aria-label="Settings" className="border-b">
      <div className="mx-auto flex w-full max-w-5xl gap-1 px-6 pt-4 md:px-10">
        {TABS.map((tab) => {
          const active = pathname === tab.href || pathname.startsWith(`${tab.href}/`)
          return (
            <Link
              key={tab.href}
              href={tab.href}
              aria-current={active ? 'page' : undefined}
              className={cn(
                '-mb-px border-b-2 px-3 py-2 text-sm transition-colors',
                active
                  ? 'border-primary font-medium text-foreground'
                  : 'border-transparent text-muted-foreground hover:text-foreground',
              )}
            >
              {tab.label}
            </Link>
          )
        })}
      </div>
    </nav>
  )
}
