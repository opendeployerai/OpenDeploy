import type { KeyboardEvent, ReactNode } from 'react'
import { DATA_TAB_LABELS, DATA_TABS, type DataTab } from '@/lib/data-migration/screen-view'
import { cn } from '@/lib/utils'

/** The Data_Migration_Screen tab bar (Plans, Runs, Compare) and the active tab's panel. */
export function DataTabs({
  active,
  onSelect,
  children,
  idPrefix = 'data',
}: {
  active: DataTab
  onSelect: (tab: DataTab) => void
  /** The content of the active tab. */
  children: ReactNode
  idPrefix?: string
}) {
  const tabId = (tab: DataTab) => `${idPrefix}-tab-${tab}`
  const panelId = (tab: DataTab) => `${idPrefix}-panel-${tab}`

  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    const index = DATA_TABS.indexOf(active)
    let next: number | null = null
    if (event.key === 'ArrowRight') next = (index + 1) % DATA_TABS.length
    else if (event.key === 'ArrowLeft') next = (index - 1 + DATA_TABS.length) % DATA_TABS.length
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = DATA_TABS.length - 1
    if (next === null) return
    event.preventDefault()
    const tab = DATA_TABS[next]
    onSelect(tab)
    const list = event.currentTarget.parentElement
    list?.querySelector<HTMLButtonElement>(`#${CSS.escape(tabId(tab))}`)?.focus()
  }

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div role="tablist" aria-label="Data migration sections" className="flex gap-1 overflow-x-auto border-b">
        {DATA_TABS.map((tab) => {
          const selected = tab === active
          return (
            <button
              key={tab}
              id={tabId(tab)}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={panelId(tab)}
              tabIndex={selected ? 0 : -1}
              onClick={() => onSelect(tab)}
              onKeyDown={onKeyDown}
              className={cn(
                '-mb-px shrink-0 border-b-2 px-3 py-2 text-sm whitespace-nowrap outline-none transition-colors focus-visible:ring-3 focus-visible:ring-ring/50',
                selected
                  ? 'border-foreground font-medium text-foreground'
                  : 'border-transparent text-muted-foreground hover:text-foreground',
              )}
            >
              {DATA_TAB_LABELS[tab]}
            </button>
          )
        })}
      </div>
      <div role="tabpanel" id={panelId(active)} aria-labelledby={tabId(active)} tabIndex={0} className="min-w-0 outline-none">
        {children}
      </div>
    </div>
  )
}
