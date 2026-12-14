import type { KeyboardEvent, ReactNode } from 'react'
import { PROJECT_TAB_LABELS, visibleProjectTabs, type ProjectTab } from '@/lib/projects/project-page-state'
import { cn } from '@/lib/utils'

export type ProjectTabsProps = {
  /** Version_Control hides the Git, User stories, and Pipeline tabs while off (R3.3). */
  versionControl: boolean
  /** The tab to show. Callers pass an already visible tab (see `effectiveProjectTab`). */
  active: ProjectTab
  onSelect: (tab: ProjectTab) => void
  /** The content of the active tab. */
  children: ReactNode
  idPrefix?: string
}

/** The Project_Page tab bar and the active tab's panel (R3.2, R3.3). */
export function ProjectTabs({ versionControl, active, onSelect, children, idPrefix = 'project' }: ProjectTabsProps) {
  const tabs = visibleProjectTabs(versionControl)
  const tabId = (tab: ProjectTab) => `${idPrefix}-tab-${tab}`
  const panelId = (tab: ProjectTab) => `${idPrefix}-panel-${tab}`

  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    const index = tabs.indexOf(active)
    let next: number | null = null
    if (event.key === 'ArrowRight') next = (index + 1) % tabs.length
    else if (event.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = tabs.length - 1
    if (next === null) return
    event.preventDefault()
    const tab = tabs[next]
    onSelect(tab)
    const list = event.currentTarget.parentElement
    list?.querySelector<HTMLButtonElement>(`#${CSS.escape(tabId(tab))}`)?.focus()
  }

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div role="tablist" aria-label="Project sections" className="flex gap-1 overflow-x-auto border-b">
        {tabs.map((tab) => {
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
              {PROJECT_TAB_LABELS[tab]}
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
