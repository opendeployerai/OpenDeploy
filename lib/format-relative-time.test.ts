import { describe, expect, it } from 'vitest'
import { formatRelativeTime } from './format-relative-time'

const NOW = new Date('2026-06-15T12:00:00.000Z')
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString()

describe('formatRelativeTime', () => {
  it.each([
    [0, 'just now'],
    [59_000, 'just now'],
    [60_000, '1 min ago'],
    [12 * 60_000, '12 min ago'],
    [59 * 60_000, '59 min ago'],
    [60 * 60_000, '1 hr ago'],
    [2 * 3_600_000 + 5 * 60_000, '2 hr ago'],
    [23 * 3_600_000, '23 hr ago'],
    [24 * 3_600_000, 'Yesterday'],
    [47 * 3_600_000, 'Yesterday'],
    [3 * 86_400_000, '3 days ago'],
    [6 * 86_400_000, '6 days ago'],
  ])('%i ms ago reads "%s"', (ms, expected) => {
    expect(formatRelativeTime(ago(ms), NOW)).toBe(expected)
  })

  it('shows a date after a week', () => {
    expect(formatRelativeTime(ago(30 * 86_400_000), NOW)).toMatch(/2026/)
  })

  it('treats future times as just now and bad input as empty', () => {
    expect(formatRelativeTime(ago(-5 * 60_000), NOW)).toBe('just now')
    expect(formatRelativeTime('not a date', NOW)).toBe('')
  })
})
