import { describe, expect, it } from 'vitest'
import type { OrgWithStatus } from '../environments/registry'
import { LOGIN_URLS } from './args'
import { reconnectPlan as reexported } from './login'
import {
  RECONNECT_LOST_MESSAGE,
  reconnectLoginBody,
  reconnectOutcome,
  reconnectPlan,
  usernameMismatchMessage,
} from './reconnect-plan'

const org: OrgWithStatus = {
  username: 'other@example.com',
  alias: 'dev',
  instanceUrl: 'https://acme.my.salesforce.com',
  orgType: 'production',
  connectedStatus: 'Connected',
  isDevHub: false,
  isExpired: false,
  expirationDate: null,
  environment: null,
}

describe('reconnectPlan module', () => {
  it('is the same function login.ts exports', () => {
    expect(reexported).toBe(reconnectPlan)
  })
})

describe('reconnectLoginBody', () => {
  it('sends the stored instance URL as the custom domain', () => {
    const plan = { alias: 'dev', loginType: 'custom' as const, instanceUrl: 'https://acme.my.salesforce.com' }
    expect(reconnectLoginBody(plan, 'me@example.com')).toEqual({
      loginType: 'custom',
      alias: 'dev',
      customUrl: 'https://acme.my.salesforce.com',
      expectUsername: 'me@example.com',
    })
  })

  it('sends no custom URL for sandbox and production', () => {
    const body = reconnectLoginBody({ alias: 'uat', loginType: 'sandbox', instanceUrl: LOGIN_URLS.sandbox }, 'me@example.com')
    expect(body).toEqual({ loginType: 'sandbox', alias: 'uat', customUrl: null, expectUsername: 'me@example.com' })
  })
})

describe('reconnectOutcome', () => {
  it('keeps waiting while its own request waits', () => {
    expect(reconnectOutcome('a', { state: 'waiting', id: 'a', alias: 'dev', startedAt: '2026-01-01T00:00:00.000Z' })).toEqual({
      kind: 'waiting',
    })
  })

  it('reports success with the expected org', () => {
    expect(reconnectOutcome('a', { state: 'succeeded', id: 'a', org, isDevHub: false })).toEqual({ kind: 'reconnected' })
  })

  it('warns when a different org was authorized (Req 2.6)', () => {
    const outcome = reconnectOutcome('a', {
      state: 'succeeded',
      id: 'a',
      org,
      isDevHub: false,
      usernameMismatch: { expected: 'me@example.com' },
    })
    expect(outcome).toEqual({ kind: 'mismatch', message: usernameMismatchMessage('me@example.com', 'other@example.com') })
    expect(outcome.kind === 'mismatch' && outcome.message).toContain('A different org was authorized')
  })

  it('passes on failure and timeout messages, and treats cancel as cancel', () => {
    expect(reconnectOutcome('a', { state: 'failed', id: 'a', message: 'boom' })).toEqual({ kind: 'error', message: 'boom' })
    expect(reconnectOutcome('a', { state: 'timed_out', id: 'a', message: 'late' })).toEqual({ kind: 'error', message: 'late' })
    expect(reconnectOutcome('a', { state: 'canceled', id: 'a', message: 'x' })).toEqual({ kind: 'canceled' })
  })

  it('reports a lost result when the state belongs to another request', () => {
    expect(reconnectOutcome('a', { state: 'idle' })).toEqual({ kind: 'error', message: RECONNECT_LOST_MESSAGE })
    expect(reconnectOutcome('a', { state: 'failed', id: 'b', message: 'boom' })).toEqual({
      kind: 'error',
      message: RECONNECT_LOST_MESSAGE,
    })
  })
})
