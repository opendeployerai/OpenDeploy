// Static-render tests for the composed Orgs_Screen (org-lifecycle-management task 12.6).
// The sections read their data through SWR, so the screen is rendered with the
// data already in the SWR cache. Sections and dialogs are covered in detail by
// connected-orgs-section.test.ts, scratch-orgs-section.test.ts,
// sandboxes-section.test.ts, and operations-list.test.ts; this file covers the
// screen as a whole and the requirements those files only test piecewise.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createElement, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { SWRConfig } from 'swr'
import { describe, expect, it } from 'vitest'
import { ORGS_PATH, OrgsLink } from '@/components/orgs-link'
import { OrgsScreen } from '@/components/orgs-screen'
import type { OrgsWithStatus, OrgWithStatus } from '@/lib/environments/registry'
import { creationGate, quotaView } from '@/lib/orgs/dev-hub'
import { ORG_OPERATIONS_ENDPOINT } from '@/lib/orgs/operations-view'
import { sandboxesEndpoint, type SandboxListJson } from '@/lib/orgs/sandbox-view'
import { NO_DEV_HUB_MESSAGE } from '@/lib/orgs/scratch-view'
import { DEV_HUB_ENDPOINT, LOGIN_ENDPOINT, ORGS_ENDPOINT } from '@/lib/orgs/screen-view'
import type { DevHubViewJson } from './use-orgs-data'

const org = (over: Partial<OrgWithStatus>): OrgWithStatus => ({
  username: 'prod@acme.com',
  alias: 'prod',
  instanceUrl: 'https://acme.my.salesforce.com',
  orgType: 'production',
  connectedStatus: 'Connected',
  isDevHub: true,
  isExpired: false,
  expirationDate: null,
  environment: null,
  ...over,
})

const orgs: OrgsWithStatus = { orgs: [org({})], environments: [], fetchedAt: '2025-06-01T12:00:00.000Z' }

const devHub = (over: Partial<DevHubViewJson>): DevHubViewJson => ({
  mode: 'cli',
  designation: { username: 'prod@acme.com', alias: 'prod', designatedAt: '2025-05-01T00:00:00.000Z', environmentId: null },
  availability: { available: true },
  reconnect: null,
  quota: quota(2, 5),
  scratchOrgs: { ok: true, value: [] },
  ...over,
})

function quota(active: number, daily: number): DevHubViewJson['quota'] {
  const limits = { active: { max: 3, remaining: active }, daily: { max: 6, remaining: daily } }
  return { ok: true, value: { ...quotaView(limits), gate: creationGate(limits), readAt: '2025-06-01T11:59:00.000Z' } }
}

const sandboxes: SandboxListJson = { productionOrg: 'prod@acme.com', sandboxes: [] }

/** Renders with `data` already fetched into the SWR cache, so no section reports loading. */
function renderCached(element: ReactElement, data: Record<string, unknown>): string {
  const cache = new Map(
    Object.entries(data).map(([key, value]) => [key, { data: value, isLoading: false, isValidating: false }]),
  )
  return renderToStaticMarkup(createElement(SWRConfig, { value: { provider: () => cache } }, element))
}

function screen(view: DevHubViewJson = devHub({})): string {
  return renderCached(createElement(OrgsScreen), {
    [ORGS_ENDPOINT]: orgs,
    [DEV_HUB_ENDPOINT]: view,
    [LOGIN_ENDPOINT]: { state: 'idle' },
    [ORG_OPERATIONS_ENDPOINT]: { operations: [] },
    [sandboxesEndpoint('prod@acme.com')]: sandboxes,
  })
}

/** The opening tag of the button whose text contains `text`. */
function buttonTag(html: string, text: string): string {
  for (const match of html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)) {
    if (match[2].replace(/<[^>]+>/g, '').includes(text)) return match[1]
  }
  throw new Error(`No button with text "${text}"`)
}

/** The HTML of the section labelled by `headingId`. */
function section(html: string, headingId: string): string {
  const start = html.indexOf(`<section aria-labelledby="${headingId}"`)
  if (start < 0) throw new Error(`No section ${headingId}`)
  return html.slice(start, html.indexOf('</section>', start))
}

describe('OrgsScreen', () => {
  it('lays out the Connected orgs, Scratch orgs, Sandboxes, and Operations sections', () => {
    const html = screen()
    expect(html).toContain('<h1 class="text-xl font-semibold tracking-tight">Orgs</h1>')
    for (const title of ['Connected orgs', 'Scratch orgs', 'Sandboxes']) expect(html).toContain(title)
    const order = ['connected-orgs-heading', 'scratch-orgs-heading', 'sandboxes-heading'].map((id) =>
      html.indexOf(`aria-labelledby="${id}"`),
    )
    expect(order.every((index) => index >= 0)).toBe(true)
    expect([...order].sort((a, b) => a - b)).toEqual(order)
    expect(html).toContain('No org operations yet')
    expect(html).toContain('href="/dashboard"')
  })

  it('shows a "Connect org" button in the Connected orgs section (R1.1)', () => {
    const connected = section(screen(), 'connected-orgs-heading')
    expect(buttonTag(connected, 'Connect org')).not.toContain('disabled=""')
    expect(connected).toContain('prod@acme.com')
  })

  it('marks a Dev_Hub in Connected orgs; the designated one is labelled as such (R3.2)', () => {
    const connected = section(screen(devHub({ designation: null, availability: null, quota: null, scratchOrgs: null })), 'connected-orgs-heading')
    expect(connected).toContain('Dev Hub')
    expect(connected).toContain('aria-label="Use prod as Dev Hub"')
    expect(section(screen(), 'connected-orgs-heading')).toContain('Designated Dev Hub')
  })

  it('asks to choose a Dev Hub and disables creation when none is set (R3.8)', () => {
    const scratch = section(
      screen(devHub({ designation: null, availability: null, quota: null, scratchOrgs: null })),
      'scratch-orgs-heading',
    )
    expect(scratch).toContain('No Dev Hub is chosen')
    const create = buttonTag(scratch, 'Create scratch org')
    expect(create).toContain('disabled=""')
    expect(create).toContain(`title="${NO_DEV_HUB_MESSAGE.replace(/"/g, '&quot;')}"`)
  })

  it('disables creation and deletion while the Dev Hub is unavailable (R3.9)', () => {
    const scratch = section(
      screen(
        devHub({
          availability: {
            available: false,
            reason: 'disconnected',
            message: 'prod is not connected.',
            loginCommand: 'sf org login web --alias prod',
          },
          quota: null,
          scratchOrgs: null,
        }),
      ),
      'scratch-orgs-heading',
    )
    expect(buttonTag(scratch, 'Create scratch org')).toContain('disabled=""')
    expect(scratch).toContain('Scratch org creation is off. The Dev Hub is unavailable: prod is not connected.')
    expect(scratch).toContain('creation and deletion are off')
  })

  it('enables creation with quota left, and disables it naming the reached limit (R4.6)', () => {
    expect(buttonTag(section(screen(), 'scratch-orgs-heading'), 'Create scratch org')).not.toContain('disabled=""')

    const scratch = section(screen(devHub({ quota: quota(2, 0) })), 'scratch-orgs-heading')
    expect(buttonTag(scratch, 'Create scratch org')).toContain('disabled=""')
    expect(scratch).toContain('Scratch org creation is off. The Dev Hub has reached its daily scratch org limit.')
    expect(scratch).toContain('Limit reached')
  })

  it('offers Create sandbox for a connected production org and states licenses are not reported (R10.11)', () => {
    const sandboxSection = section(screen(), 'sandboxes-heading')
    expect(buttonTag(sandboxSection, 'Create sandbox')).not.toContain('disabled=""')
    expect(sandboxSection).toContain('does not report how many sandbox licenses remain')
  })
})

describe('Orgs nav link', () => {
  it('links to the Orgs_Screen', () => {
    const html = renderToStaticMarkup(createElement(OrgsLink))
    expect(ORGS_PATH).toBe('/orgs')
    expect(html).toContain('href="/orgs"')
    expect(html).toContain('Orgs')
  })

  it('is in the dashboard header, and /orgs renders the OrgsScreen', () => {
    // The dashboard page is an async server component that reads storage, so its source is checked instead.
    const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8')
    const dashboard = read('../../app/(workspace)/dashboard/page.tsx')
    expect(dashboard).toContain("import { OrgsLink } from '@/components/orgs-link'")
    expect(dashboard).toMatch(/<header[\s\S]*<OrgsLink \/>[\s\S]*<\/header>/)
    const orgsPage = read('../../app/(workspace)/orgs/page.tsx')
    expect(orgsPage).toContain('<OrgsScreen />')
  })
})
