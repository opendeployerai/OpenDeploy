import { describe, expect, it } from 'vitest'
import { activeNavSection, NAV_ITEMS } from './navigation'

describe('sidebar navigation', () => {
  it('lists the sections in the sidebar order', () => {
    expect(NAV_ITEMS.map((item) => item.label)).toEqual(['Dashboard', 'Projects', 'Deployments', 'Approvals', 'Settings'])
  })

  it.each([
    ['/dashboard', 'dashboard'],
    ['/projects', 'projects'],
    ['/projects/p1/pipeline/setup', 'projects'],
    ['/deployments', 'deployments'],
    ['/deployments/d1/review', 'deployments'],
    ['/approvals/a1', 'approvals'],
    ['/settings/environments', 'settings'],
    ['/settings/agent/activity', 'settings'],
  ])('%s is in the %s section', (pathname, section) => {
    expect(activeNavSection(pathname)).toBe(section)
  })

  it('does not match a longer name or an unknown page', () => {
    expect(activeNavSection('/projectsx')).toBeNull()
    expect(activeNavSection('/assistant')).toBeNull()
    expect(activeNavSection('/')).toBeNull()
  })
})
