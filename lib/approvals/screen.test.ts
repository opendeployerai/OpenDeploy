import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  approvalActionFailure,
  approvalsLinkLabel,
  countdownText,
  isExpired,
  pendingBadgeText,
  requestedByText,
  sortApprovals,
} from './screen'

const NOW = Date.parse('2025-01-01T00:00:00.000Z')
const at = (ms: number) => new Date(NOW + ms).toISOString()

describe('countdownText (R25.2)', () => {
  it('shows hours and minutes, minutes and seconds, or seconds', () => {
    expect(countdownText(at((23 * 3600 + 59 * 60 + 30) * 1000), NOW)).toBe('Expires in 23 h 59 min')
    expect(countdownText(at((4 * 60 + 12) * 1000), NOW)).toBe('Expires in 4 min 12 s')
    expect(countdownText(at(9_500), NOW)).toBe('Expires in 9 s')
  })

  it('switches units at the hour and minute boundaries', () => {
    expect(countdownText(at(24 * 3600 * 1000), NOW)).toBe('Expires in 24 h 0 min')
    expect(countdownText(at(3600 * 1000), NOW)).toBe('Expires in 1 h 0 min')
    expect(countdownText(at(3599 * 1000), NOW)).toBe('Expires in 59 min 59 s')
    expect(countdownText(at(60 * 1000), NOW)).toBe('Expires in 1 min 0 s')
    expect(countdownText(at(59 * 1000), NOW)).toBe('Expires in 59 s')
    expect(countdownText(at(1000), NOW)).toBe('Expires in 1 s')
  })

  it('says Expired once less than a second is left', () => {
    expect(countdownText(at(999), NOW)).toBe('Expired')
    expect(isExpired(at(999), NOW)).toBe(false)
  })

  it('says Expired at and after the expiry time', () => {
    expect(countdownText(at(0), NOW)).toBe('Expired')
    expect(countdownText(at(-60_000), NOW)).toBe('Expired')
    expect(isExpired(at(0), NOW)).toBe(true)
    expect(isExpired(at(1), NOW)).toBe(false)
  })

  it('keeps an unparseable expiry as text', () => {
    expect(countdownText('soon', NOW)).toBe('Expires soon')
    expect(isExpired('soon', NOW)).toBe(false)
  })

  it('never shows a countdown once expired, and always one before', () => {
    fc.assert(
      fc.property(fc.integer({ min: -86_400_000, max: 86_400_000 }), (offset) => {
        const text = countdownText(at(offset), NOW)
        expect(text === 'Expired').toBe(offset < 1000)
      }),
    )
  })
})

describe('header badge (R25.1)', () => {
  it('shows no badge when nothing is pending', () => {
    expect(pendingBadgeText(0)).toBeNull()
    expect(pendingBadgeText(undefined)).toBeNull()
    expect(approvalsLinkLabel(0)).toBe('Approvals')
  })

  it('shows the count, capped at 99+', () => {
    expect(pendingBadgeText(1)).toBe('1')
    expect(pendingBadgeText(150)).toBe('99+')
    expect(approvalsLinkLabel(1)).toBe('Approvals, 1 pending')
    expect(approvalsLinkLabel(3)).toBe('Approvals, 3 pending')
  })
})

describe('requestedByText', () => {
  it('shows name and version, or a fallback', () => {
    expect(requestedByText({ name: 'Claude Code', version: '1.2' })).toBe('Claude Code 1.2')
    expect(requestedByText({ name: 'Cursor', version: '' })).toBe('Cursor')
    expect(requestedByText(null)).toBe('Unknown client')
  })
})

describe('sortApprovals (R25.2)', () => {
  it('puts pending first, each group newest first', () => {
    const items = [
      { id: 'a', status: 'rejected' as const, requestedAt: at(3000) },
      { id: 'b', status: 'pending' as const, requestedAt: at(1000) },
      { id: 'c', status: 'pending' as const, requestedAt: at(2000) },
      { id: 'd', status: 'expired' as const, requestedAt: at(500) },
    ]
    expect(sortApprovals(items).map((item) => item.id)).toEqual(['c', 'b', 'a', 'd'])
  })
})

describe('approvalActionFailure (R7.7, R25.4)', () => {
  it('flags a 400 confirmation_mismatch', () => {
    const failure = approvalActionFailure(
      400,
      { error: 'Type Production exactly to approve.', code: 'confirmation_mismatch', approval: { id: 'x' } },
      'fallback',
    )
    expect(failure).toEqual({
      mismatch: true,
      code: 'confirmation_mismatch',
      message: 'Type Production exactly to approve.',
      reasons: [],
      approval: { id: 'x' },
    })
  })

  it('reads the gate reasons of a 409 failed_to_start', () => {
    const failure = approvalActionFailure(
      409,
      {
        error: 'The deployment did not start.',
        code: 'failed_to_start',
        approval: null,
        reasons: [{ code: 'target_busy', message: 'Another deployment is running.' }, { code: 'validation_stale' }],
      },
      'fallback',
    )
    expect(failure.mismatch).toBe(false)
    expect(failure.reasons).toEqual(['Another deployment is running.', 'validation_stale'])
    expect(failure.approval).toBeNull()
  })

  it('falls back when the body is not JSON', () => {
    expect(approvalActionFailure(500, null, 'Could not approve.')).toEqual({
      mismatch: false,
      code: null,
      message: 'Could not approve.',
      reasons: [],
      approval: null,
    })
  })
})
