import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { OrgWithStatus } from '@/lib/environments/registry'
import { ConnectedOrgsTable } from './connected-orgs-section'
import { LoginEnded, LoginForm, LoginSucceeded, LoginWaiting } from './login-dialog'

const org = (over: Partial<OrgWithStatus>): OrgWithStatus => ({
  username: 'dev@acme.com',
  alias: 'dev',
  instanceUrl: 'https://acme.my.salesforce.com',
  orgType: 'production',
  connectedStatus: 'Connected',
  isDevHub: false,
  isExpired: false,
  expirationDate: null,
  environment: null,
  ...over,
})

const noop = () => {}

function table(props: Partial<Parameters<typeof ConnectedOrgsTable>[0]>) {
  return renderToStaticMarkup(
    createElement(ConnectedOrgsTable, {
      orgs: [],
      isLoading: false,
      designatedDevHub: null,
      opening: null,
      designating: null,
      loginWaiting: false,
      onOpen: noop,
      onUseAsDevHub: noop,
      onSaveAsEnvironment: noop,
      onReconnect: noop,
      ...props,
    }),
  )
}

describe('ConnectedOrgsTable', () => {
  it('shows loading and empty states', () => {
    expect(table({ orgs: null, isLoading: true })).toContain('Loading orgs')
    expect(table({ orgs: [] })).toContain('Use Connect org')
  })

  it('marks Dev_Hubs and offers Use as Dev Hub (R3.2)', () => {
    const html = table({ orgs: [org({ alias: 'hub', username: 'hub@acme.com', isDevHub: true })] })
    expect(html).toContain('Dev Hub')
    expect(html).toContain('aria-label="Use hub as Dev Hub"')
    expect(html).toContain('aria-label="Save hub as environment"')
    expect(html).toContain('aria-label="Open hub"')
  })

  it('marks the Designated_Dev_Hub without a Use as Dev Hub action', () => {
    const html = table({
      orgs: [org({ alias: 'hub', username: 'hub@acme.com', isDevHub: true })],
      designatedDevHub: 'hub@acme.com',
    })
    expect(html).toContain('Designated Dev Hub')
    expect(html).not.toContain('Use hub as Dev Hub')
  })

  it('shows the saved environment and Reconnect for a disconnected org', () => {
    const html = table({
      orgs: [
        org({
          connectedStatus: 'RefreshTokenAuthError',
          environment: { label: 'QA' } as OrgWithStatus['environment'],
        }),
      ],
      loginWaiting: true,
    })
    expect(html).toContain('QA')
    expect(html).not.toContain('Save dev as environment')
    expect(html).toContain('RefreshTokenAuthError')
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*aria-label="Reconnect dev"/)
  })
})

describe('login dialog parts', () => {
  it('asks for a Login_Type and alias, and a URL for Custom domain (R1.2)', () => {
    const render = (loginType: 'production' | 'custom') =>
      renderToStaticMarkup(
        createElement(LoginForm, {
          values: { loginType, alias: '', customUrl: '' },
          errors: { alias: 'Enter an alias for the org.' },
          serverError: null,
          isSubmitting: false,
          onChange: noop,
          onSubmit: noop,
          onClose: noop,
        }),
      )
    const html = render('production')
    expect(html).toContain('Production')
    expect(html).toContain('Sandbox')
    expect(html).toContain('Custom domain')
    expect(html).toContain('Alias')
    expect(html).toContain('Enter an alias for the org.')
    expect(html).not.toContain('Custom domain URL')
    expect(render('custom')).toContain('Custom domain URL')
  })

  it('shows the waiting state with a Cancel button (R1.7)', () => {
    const html = renderToStaticMarkup(
      createElement(LoginWaiting, {
        alias: 'qa',
        startedAt: '2025-01-01T00:00:00.000Z',
        isCanceling: false,
        error: null,
        onCancel: noop,
      }),
    )
    expect(html).toContain('Waiting for the browser login')
    expect(html).toContain('Cancel login')
  })

  it('offers Save as environment and Use as Dev Hub after a Dev_Hub login (R1.12, R1.13)', () => {
    const state = {
      state: 'succeeded' as const,
      id: 'login_1',
      org: org({ alias: 'hub', username: 'hub@acme.com', isDevHub: true }),
      isDevHub: true,
    }
    const props = { state, designatedDevHub: null, isDesignating: false, devHubError: null, onSaved: async () => {}, onUseAsDevHub: noop, onDone: noop }
    const html = renderToStaticMarkup(createElement(LoginSucceeded, props))
    expect(html).toContain('hub@acme.com')
    expect(html).toContain('Production')
    expect(html).toContain('Save as environment')
    expect(html).toContain('Use as Dev Hub')

    const plain = renderToStaticMarkup(
      createElement(LoginSucceeded, { ...props, state: { ...state, isDevHub: false, org: org({}) } }),
    )
    expect(plain).toContain('Save as environment')
    expect(plain).not.toContain('Use as Dev Hub')
  })

  it("shows the CLI's message when a login fails (R1.14)", () => {
    const html = renderToStaticMarkup(
      createElement(LoginEnded, { title: 'Login failed', message: 'Invalid client', onRetry: noop, onClose: noop }),
    )
    expect(html).toContain('role="alert"')
    expect(html).toContain('Invalid client')
  })
})
