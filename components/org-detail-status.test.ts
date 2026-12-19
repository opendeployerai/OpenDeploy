// Static-render tests for the shared Org_Detail status control and hook
// (org-metadata-cache R3.7–R3.9, R7.1–R7.3). There is no DOM test environment
// in this repo, so clicks are not simulated; each screen's Refresh request is
// covered by its own component tests.
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { SWRConfig } from 'swr'
import { describe, expect, it } from 'vitest'
import { OrgDetailStatus } from '@/components/org-detail-status'
import { useOrgDetail, type WithDetail } from '@/components/use-org-detail'
import type { DetailView } from '@/lib/org-details/view-state'

const NOW = Date.parse('2025-06-01T12:00:00.000Z')
const READ_AT = '2025-06-01T11:57:00.000Z'

function status(view: DetailView): string {
  return renderToStaticMarkup(createElement(OrgDetailStatus, { view, onRefresh: () => {}, label: 'environments', now: NOW }))
}

describe('OrgDetailStatus', () => {
  it('shows the relative Read_Time with the exact time on hover and focus, and a Refresh button (R3.9)', () => {
    const html = status({ kind: 'ready', readAt: READ_AT, refreshing: false, retrying: false })
    expect(html).toMatch(new RegExp(`<time[^>]*dateTime="${READ_AT}"[^>]*title="[^"]+"[^>]*tabindex="0"[^>]*>Read 3 minutes ago</time>`, 'i'))
    expect(html).toMatch(/<button[^>]*aria-label="Refresh environments"[^>]*>.*Refresh<\/button>/)
    expect(html).not.toContain('disabled=""')
    expect(html).not.toContain('role="alert"')
  })

  it('shows that a Refresh is running and keeps the Read_Time (R3.7)', () => {
    const html = status({ kind: 'ready', readAt: READ_AT, refreshing: true, retrying: false })
    expect(html).toContain('Read 3 minutes ago')
    expect(html).toContain('Refreshing…')
    expect(html).toContain('animate-spin')
    expect(html).toContain('disabled=""')
  })

  it('shows the failure next to the Refresh control with the Read_Time kept (R3.8, R7.1)', () => {
    const html = status({ kind: 'ready-with-warning', readAt: READ_AT, message: 'The Salesforce CLI is busy.', refreshing: false, retrying: false })
    const buttonAt = html.indexOf('aria-label="Refresh environments"')
    const alertAt = html.indexOf('role="alert"')
    expect(html).toContain('Read 3 minutes ago')
    expect(buttonAt).toBeGreaterThan(-1)
    expect(alertAt).toBeGreaterThan(buttonAt)
    expect(html).toContain('Could not refresh: The Salesforce CLI is busy.')
  })

  it('shows Retrying while a failed request is retried (R7.2)', () => {
    const html = status({ kind: 'ready-with-warning', readAt: READ_AT, message: 'timeout', refreshing: false, retrying: true })
    expect(html).toContain('Retrying…')
  })

  it('shows the error with a Retry control when there is no data (R7.3)', () => {
    const html = status({ kind: 'error', message: 'Could not load environments.', retrying: false })
    expect(html).toMatch(/role="alert"[^>]*>Could not load environments\.<\/p>/)
    expect(html).toMatch(/<button[^>]*aria-label="Retry loading environments"[^>]*>Retry<\/button>/)
  })

  it('renders nothing while the first request loads', () => {
    expect(status({ kind: 'loading', retrying: false })).toBe('')
  })
})

type Body = WithDetail & { items: string[] }
const KEY = '/api/things'

function Probe() {
  const { view, data } = useOrgDetail<Body>(KEY)
  return createElement('pre', null, JSON.stringify({ view, items: data?.items ?? null }))
}

function probe(entry: Record<string, unknown>): { view: DetailView; items: string[] | null } {
  const cache = new Map([[KEY, { isLoading: false, isValidating: false, ...entry }]])
  const html = renderToStaticMarkup(createElement(SWRConfig, { value: { provider: () => cache } }, createElement(Probe)))
  const json = html.replace(/^<pre>|<\/pre>$/g, '').replaceAll('&quot;', '"')
  return JSON.parse(json)
}

describe('useOrgDetail', () => {
  it('is ready with the route Read_Time', () => {
    const result = probe({ data: { items: ['a'], detail: { readAt: READ_AT, stale: false, refreshing: false } } })
    expect(result.items).toEqual(['a'])
    expect(result.view).toEqual({ kind: 'ready', readAt: READ_AT, refreshing: false, retrying: false })
  })

  it('shows a Stored_Copy returned with refreshError as data with a warning (R7.1)', () => {
    const detail = { readAt: READ_AT, stale: true, refreshing: false, refreshError: { kind: 'timeout', message: 'sf timed out' } }
    const result = probe({ data: { items: ['a'], detail } })
    expect(result.items).toEqual(['a'])
    expect(result.view).toMatchObject({ kind: 'ready-with-warning', message: 'sf timed out' })
  })

  it('keeps the data and warns when the request fails, retrying while SWR revalidates (R7.1, R7.2)', () => {
    const result = probe({
      data: { items: ['a'], detail: { readAt: READ_AT, stale: false, refreshing: false } },
      error: new Error('Request failed.'),
      isValidating: true,
    })
    expect(result.items).toEqual(['a'])
    expect(result.view).toEqual({ kind: 'ready-with-warning', readAt: READ_AT, message: 'Request failed.', refreshing: false, retrying: true })
  })

  it('is an error when the request fails with no data (R7.3)', () => {
    const result = probe({ error: new Error('Salesforce CLI is not installed.') })
    expect(result.view).toEqual({ kind: 'error', message: 'Salesforce CLI is not installed.', retrying: false })
  })
})
