/** Workspace sections shown in the sidebar, in order. Icons are chosen by the sidebar. */
export type NavSection = 'dashboard' | 'projects' | 'deployments' | 'approvals' | 'settings'

export type NavItem = {
  section: NavSection
  label: string
  href: string
  /** Path prefixes that mark the item as the current page. */
  matches: readonly string[]
}

export const NAV_ITEMS: readonly NavItem[] = [
  { section: 'dashboard', label: 'Dashboard', href: '/dashboard', matches: ['/dashboard'] },
  { section: 'projects', label: 'Projects', href: '/projects', matches: ['/projects'] },
  { section: 'deployments', label: 'Deployments', href: '/deployments', matches: ['/deployments'] },
  { section: 'approvals', label: 'Approvals', href: '/approvals', matches: ['/approvals'] },
  { section: 'settings', label: 'Settings', href: '/settings/environments', matches: ['/settings'] },
]

/** True when `pathname` is one of the item's paths or below it (`/projects/abc`, not `/projectsx`). */
export function isNavItemActive(item: NavItem, pathname: string): boolean {
  return item.matches.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`))
}

/** The section for `pathname`, or null when it is outside every section. */
export function activeNavSection(pathname: string): NavSection | null {
  return NAV_ITEMS.find((item) => isNavItemActive(item, pathname))?.section ?? null
}
