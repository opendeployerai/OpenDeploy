// Static-render tests for the Reconnect button (org-lifecycle-management R2.1).
// The login flow behind the button (plan, request body, outcome) is covered in
// lib/orgs/reconnect-plan.test.ts.
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { SWRConfig } from 'swr'
import { describe, expect, it } from 'vitest'
import { EnvironmentSettingsScreen } from '@/components/environment-settings-screen'
import { ReconnectButton } from '@/components/reconnect-button'
import type { Availability, EnvironmentWithStatus, OrgsWithStatus } from '@/lib/environments/registry'
import { reconnectPlan } from '@/lib/orgs/reconnect-plan'

const environment = (label: string, availability: Availability, over: Partial<EnvironmentWithStatus> = {}): EnvironmentWithStatus => ({
  id: `env-${label}`,
  username: `${label.toLowerCase()}@acme.com`,
  alias: label.toLowerCase(),
  label,
  orgType: 'sandbox',
  instanceUrl: null,
  position: 0,
  mode: 'cli',
  createdAt: '2025-01-01T00:00:00.000Z',
  removedAt: null,
  availability,
  ...over,
})

function settingsScreen(environments: EnvironmentWithStatus[]): string {
  const data: OrgsWithStatus = { orgs: [], environments, fetchedAt: '2025-06-01T12:00:00.000Z' }
  const cache = new Map([['/api/orgs', { data, isLoading: false, isValidating: false }]])
  return renderToStaticMarkup(
    createElement(SWRConfig, { value: { provider: () => cache } }, createElement(EnvironmentSettingsScreen)),
  )
}

describe('ReconnectButton', () => {
  it('renders an enabled Reconnect button named after the org', () => {
    const html = renderToStaticMarkup(
      createElement(ReconnectButton, {
        plan: reconnectPlan({ alias: 'uat', username: 'uat@acme.com', orgType: 'sandbox', instanceUrl: null }),
        username: 'uat@acme.com',
        label: 'UAT',
        onReconnected: () => {},
      }),
    )
    expect(html).toMatch(/<button[^>]*aria-label="Reconnect UAT"[^>]*>Reconnect<\/button>/)
    expect(html).not.toContain('disabled=""')
    expect(html).not.toContain('role="alert"')
  })
})

describe('Reconnect on the environment settings screen (R2.1)', () => {
  const disconnected = environment('UAT', {
    available: false,
    reason: 'disconnected',
    loginCommand: 'sf org login web --alias uat --instance-url https://test.salesforce.com',
  })
  const notAuthorized = environment('QA', {
    available: false,
    reason: 'not_authorized',
    loginCommand: 'sf org login web --alias qa --instance-url https://test.salesforce.com',
  })
  const connected = environment('Prod', { available: true }, { orgType: 'production' })
  const removed = environment(
    'Old',
    { available: false, reason: 'removed', loginCommand: null },
    { removedAt: '2025-05-01T00:00:00.000Z' },
  )

  it('shows Reconnect next to the sf org login web command for each unavailable environment', () => {
    const html = settingsScreen([disconnected, notAuthorized])
    for (const env of [disconnected, notAuthorized]) {
      const command = env.availability.available ? '' : (env.availability.loginCommand as string)
      const commandAt = html.indexOf(command)
      const buttonAt = html.indexOf(`aria-label="Reconnect ${env.label}"`)
      expect(commandAt).toBeGreaterThan(-1)
      expect(buttonAt).toBeGreaterThan(commandAt)
    }
    expect(html).toContain('Disconnected')
    expect(html).toContain('Not authorized')
  })

  it('shows no Reconnect for a connected or removed environment', () => {
    const html = settingsScreen([connected, removed])
    expect(html).toContain('Prod')
    expect(html).not.toContain('aria-label="Reconnect')
    expect(html).not.toContain('Or log in from OpenDeployer')
  })
})
