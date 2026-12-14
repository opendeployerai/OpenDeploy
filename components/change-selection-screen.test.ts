import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { SWRConfig } from 'swr'
import { describe, expect, it, vi } from 'vitest'
import { applyChangeFilters, DEFAULT_CHANGE_FILTERS } from '@/lib/change-filters'
import { filterChangeList } from '@/lib/changes/namespace'
import { withNamespaceDefaults } from '@/lib/changes/namespace-view'
import type { ChangeListingResponse } from '@/lib/changes/selection-view'
import { AssistantPanelProvider } from './assistant-panel'
import { ChangeSelectionScreen } from './change-selection-screen'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {} }) }))

const change = (name: string, extra: Record<string, unknown> = {}) => ({
  id: `ApexClass:${name}`,
  type: 'ApexClass',
  name,
  modifiedBy: 'Ada',
  lastModified: '2026-12-01T10:00:00.000Z',
  kind: 'changed' as const,
  ...extra,
})

const changes: ChangeListingResponse['changes'] = [
  change('Local'),
  change('own__Helper', { namespace: 'own', displayName: 'Helper', installed: false }),
  change('pkg__Billing', { namespace: 'pkg', displayName: 'Billing', installed: true }),
  change('pkg__Tax', { namespace: 'pkg', displayName: 'Tax', installed: true }),
]

function renderScreen({
  show = false,
  selected = [] as string[],
}: { show?: boolean; selected?: string[] } = {}) {
  const deployment = {
    id: 'd1',
    name: 'Release',
    status: 'draft',
    sourceEnvId: 'src',
    targetEnvId: 'tgt',
    sourceLabel: 'Dev',
    targetLabel: 'Prod',
    changes: selected.map((id) => changes.find((c) => c.id === id)!),
  }
  const listing: ChangeListingResponse = {
    tracking: true,
    changes,
    fetchedAt: '2026-12-01T10:00:00.000Z',
    windowDays: 30,
  }
  return renderToStaticMarkup(
    createElement(
      SWRConfig,
      {
        value: {
          provider: () => new Map(),
          fallback: {
            '/api/deployments/d1': { deployment },
            '/api/environments/src/changes': listing,
            '/api/settings': { settings: { showManagedComponents: show } },
          },
        },
      },
      createElement(
        AssistantPanelProvider,
        { assistantEnabled: false },
        createElement(ChangeSelectionScreen, { deploymentId: 'd1' }),
      ),
    ),
  )
}

describe('ChangeSelectionScreen namespaces', () => {
  it('hides Installed_Components by default and says how many are hidden (R7.2, R7.3)', () => {
    const html = renderScreen()
    expect(html).toContain('value="ApexClass:Local"')
    expect(html).toContain('value="ApexClass:own__Helper"')
    expect(html).not.toContain('value="ApexClass:pkg__Billing"')
    expect(html).not.toContain('value="ApexClass:pkg__Tax"')
    expect(html).toContain('2 managed package components are hidden.')
    expect(html).toContain('Show managed package components')
  })

  it('shows the Display_Name with a namespace badge and the full name tooltip (R6.3)', () => {
    const html = renderScreen()
    expect(html).toContain('title="own__Helper"')
    expect(html).toContain('aria-label="Namespace own"')
    expect(html).toMatch(/>Helper<\/span>/)
  })

  it('lists Installed_Components with the Managed chip when the setting is on', () => {
    const html = renderScreen({ show: true })
    expect(html).toContain('value="ApexClass:pkg__Billing"')
    expect(html).toContain('Belongs to an installed managed package.')
    expect(html).toContain('Hide managed package components')
  })

  it('counts only listed changes in the Namespace filter (R7.4)', () => {
    const hidden = renderScreen()
    expect(hidden).toContain('No namespace (1)')
    expect(hidden).toContain('own (1)')
    expect(hidden).not.toContain('pkg (')
    expect(renderScreen({ show: true })).toContain('pkg (2)')
  })

  it('warns when the selection holds an Installed_Component (R7.5)', () => {
    expect(renderScreen({ selected: ['ApexClass:Local'] })).not.toContain('installed-selection-warning')
    const html = renderScreen({ selected: ['ApexClass:Local', 'ApexClass:pkg__Tax'] })
    expect(html).toContain('installed-selection-warning')
    expect(html).toContain('1 selected component belongs to an installed managed package.')
  })

  it('searches the full name and the Display_Name, as the screen filters the list (R6.6)', () => {
    const { visible } = filterChangeList(changes.map(withNamespaceDefaults), { showInstalled: false })
    const search = (query: string) =>
      applyChangeFilters(visible, { ...DEFAULT_CHANGE_FILTERS, query }).map((c) => c.name)
    expect(search('own__help')).toEqual(['own__Helper'])
    expect(search('helper')).toEqual(['own__Helper'])
    // Hidden Installed_Components stay out of search results.
    expect(search('billing')).toEqual([])
  })
})
