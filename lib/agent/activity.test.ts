import { describe, expect, it } from 'vitest'
import {
  ACTIVITY_ENDPOINT,
  activityClientLabel,
  activityEventLabel,
  activityPageKey,
  activityUrl,
  dateRangeError,
  pendingApprovalBanner,
} from './activity'

function params(url: string | null): Record<string, string> {
  expect(url).not.toBeNull()
  const [path, query = ''] = url!.split('?')
  expect(path).toBe(ACTIVITY_ENDPOINT)
  return Object.fromEntries(new URLSearchParams(query))
}

describe('activityUrl (R25.6, R25.7)', () => {
  it('leaves blank filters out', () => {
    expect(activityUrl({ client: '', tool: '  ', outcome: '', since: '', until: '' })).toBe(ACTIVITY_ENDPOINT)
  })

  it('sends set filters trimmed, with the cursor and limit', () => {
    expect(
      params(
        activityUrl({
          client: ' Claude Code ',
          tool: 'deploy',
          outcome: 'denied',
          since: '2025-01-01',
          until: '2025-01-31',
          relatedId: 'dep_1',
          cursor: '42',
          limit: 50,
        }),
      ),
    ).toEqual({
      client: 'Claude Code',
      tool: 'deploy',
      outcome: 'denied',
      since: '2025-01-01',
      until: '2025-01-31',
      relatedId: 'dep_1',
      cursor: '42',
      limit: '50',
    })
  })

  it('encodes values that need it', () => {
    expect(params(activityUrl({ client: 'a&b=c' })).client).toBe('a&b=c')
  })
})

describe('activityPageKey', () => {
  const key = activityPageKey({ relatedId: 'promo_1', limit: 20 })

  it('fetches the first page without a cursor', () => {
    expect(params(key(0, null))).toEqual({ relatedId: 'promo_1', limit: '20' })
  })

  it('follows the previous page cursor and stops at the last page', () => {
    expect(params(key(1, { items: [], nextCursor: '7' })).cursor).toBe('7')
    expect(key(2, { items: [], nextCursor: null })).toBeNull()
  })
})

describe('dateRangeError', () => {
  it('accepts an open or ordered range and rejects an end before the start', () => {
    expect(dateRangeError({ since: '', until: '2025-01-01' })).toBeNull()
    expect(dateRangeError({ since: '2025-01-01', until: '2025-01-01' })).toBeNull()
    expect(dateRangeError({ since: '2025-02-01', until: '2025-01-01' })).toMatch(/before the start/)
  })
})

describe('entry labels', () => {
  it('names the tool for a tool call and the event for an approval', () => {
    expect(activityEventLabel({ kind: 'tool', toolName: 'start_deployment', approvalEvent: null })).toBe(
      'start_deployment',
    )
    expect(activityEventLabel({ kind: 'approval', toolName: null, approvalEvent: 'approved' })).toBe(
      'Approval approved',
    )
  })

  it('shows the client with its version, or who decided an approval without one', () => {
    expect(activityClientLabel({ clientName: 'Cursor', clientVersion: '1.2', channel: null })).toBe('Cursor 1.2')
    expect(activityClientLabel({ clientName: 'Cursor', clientVersion: null, channel: null })).toBe('Cursor')
    expect(activityClientLabel({ clientName: null, clientVersion: null, channel: 'ui' })).toBe('You, in OpenDeployer')
    expect(activityClientLabel({ clientName: null, clientVersion: null, channel: 'system' })).toBe('OpenDeployer')
  })
})

describe('pendingApprovalBanner', () => {
  const approval = { address: '/approvals/apr_1', expiresAt: '2025-01-01T00:15:00.000Z' }

  it('links to the approval while it is pending', () => {
    expect(pendingApprovalBanner({ ...approval, status: 'pending' })).toMatchObject({
      href: '/approvals/apr_1',
      expiresAt: approval.expiresAt,
    })
  })

  it('shows nothing without a pending approval', () => {
    expect(pendingApprovalBanner(null)).toBeNull()
    expect(pendingApprovalBanner({ ...approval, status: 'approved' })).toBeNull()
  })
})
