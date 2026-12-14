import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { SWRConfig } from 'swr'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  InstalledSelectionWarning,
  ManagedComponentsNotice,
  ManagedPackageChip,
  useShowManagedComponents,
  type ShowManagedComponents,
} from './namespace-controls'

const noop = () => {}

type CacheEntry = { data?: { settings: { showManagedComponents?: boolean } } }

/** Renders the hook once with `/api/settings` data in the SWR cache and returns its result. */
function renderHook(settings: { showManagedComponents?: boolean } | undefined) {
  const cache = new Map<string, CacheEntry>()
  let result: ShowManagedComponents | undefined
  function Probe() {
    result = useShowManagedComponents()
    return createElement('span', null, String(result.show))
  }
  const html = renderToStaticMarkup(
    createElement(
      SWRConfig,
      {
        value: {
          provider: () => cache as never,
          fallback: settings ? { '/api/settings': { settings } } : {},
        },
      },
      createElement(Probe),
    ),
  )
  return { html, cache, result: result! }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('useShowManagedComponents', () => {
  it('reads showManagedComponents from /api/settings (R7.6)', () => {
    expect(renderHook({ showManagedComponents: true }).html).toBe('<span>true</span>')
    expect(renderHook({ showManagedComponents: false }).html).toBe('<span>false</span>')
  })

  it('hides Installed_Components until the setting loads or when it is unset (R7.2)', () => {
    expect(renderHook(undefined).html).toBe('<span>false</span>')
    expect(renderHook({}).html).toBe('<span>false</span>')
  })

  it('saves the choice with PUT /api/settings and caches the response (R7.6)', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ settings: { showManagedComponents: true } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    )
    vi.stubGlobal('fetch', fetchMock)
    const { result, cache } = renderHook({ showManagedComponents: false })

    await result.setShow(true)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('/api/settings')
    expect(init.method).toBe('PUT')
    expect(JSON.parse(String(init.body))).toEqual({ showManagedComponents: true })
    expect(cache.get('/api/settings')?.data?.settings.showManagedComponents).toBe(true)
  })

  it('does not throw when saving fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ error: { message: 'nope' } }), { status: 500 })),
    )
    const { result } = renderHook({ showManagedComponents: false })
    await expect(result.setShow(true)).resolves.toBeUndefined()
  })
})

function renderNotice(over: Partial<Parameters<typeof ManagedComponentsNotice>[0]> = {}) {
  return renderToStaticMarkup(
    createElement(ManagedComponentsNotice, { hiddenCount: 3, show: false, hasInstalled: true, onToggle: noop, ...over }),
  )
}

describe('ManagedComponentsNotice', () => {
  it('states how many components are hidden and offers to show them (R7.3)', () => {
    const html = renderNotice()
    expect(html).toContain('3 managed package components are hidden.')
    expect(html).toContain('Show managed package components')
  })

  it('uses the singular for one hidden component', () => {
    expect(renderNotice({ hiddenCount: 1 })).toContain('1 managed package component is hidden.')
  })

  it('offers to hide them again while they are shown', () => {
    const html = renderNotice({ show: true, hiddenCount: 0 })
    expect(html).toContain('Showing managed package components.')
    expect(html).toContain('Hide managed package components')
    expect(html).not.toContain('are hidden')
  })

  it('renders nothing when the list has no Installed_Component', () => {
    expect(renderNotice({ hasInstalled: false, hiddenCount: 0 })).toBe('')
  })

  it('shows a save error as an alert', () => {
    const html = renderNotice({ hasInstalled: false, error: 'Could not save the setting.' })
    expect(html).toContain('role="alert"')
    expect(html).toContain('Could not save the setting.')
  })

  it('disables the toggle while saving', () => {
    expect(renderNotice({ disabled: true })).toMatch(/<button[^>]*disabled=""/)
  })
})

describe('ManagedPackageChip', () => {
  it('marks an Installed_Component row', () => {
    const html = renderToStaticMarkup(createElement(ManagedPackageChip))
    expect(html).toContain('Managed')
    expect(html).toContain('title="Belongs to an installed managed package."')
  })
})

describe('InstalledSelectionWarning', () => {
  it('renders nothing when no Installed_Component is selected', () => {
    expect(renderToStaticMarkup(createElement(InstalledSelectionWarning, { count: 0 }))).toBe('')
  })

  it('warns that installed package components usually cannot be retrieved or deployed (R7.5)', () => {
    const html = renderToStaticMarkup(createElement(InstalledSelectionWarning, { count: 2 }))
    expect(html).toContain('role="status"')
    expect(html).toContain('2 selected components belong to an installed managed package.')
    expect(html).toContain('usually cannot be retrieved or deployed')
  })
})
