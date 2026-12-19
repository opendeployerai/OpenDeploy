import { describe, expect, it } from 'vitest'
import { detailViewState, formatReadTime, withRefreshParam } from './view-state'

const NOW = Date.parse('2025-06-01T12:00:00.000Z')
const ago = (ms: number) => new Date(NOW - ms).toISOString()
const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

describe('formatReadTime (R3.9)', () => {
  it.each([
    [0, 'Read just now'],
    [59 * SECOND, 'Read just now'],
    [MINUTE - 1, 'Read just now'],
    [MINUTE, 'Read 1 minute ago'],
    [2 * MINUTE, 'Read 2 minutes ago'],
    [HOUR - 1, 'Read 59 minutes ago'],
    [3 * MINUTE + 30 * SECOND, 'Read 3 minutes ago'],
    [59 * MINUTE + 59 * SECOND, 'Read 59 minutes ago'],
    [HOUR, 'Read 1 hour ago'],
    [2 * HOUR, 'Read 2 hours ago'],
    [23 * HOUR + 59 * MINUTE, 'Read 23 hours ago'],
    [DAY - 1, 'Read 23 hours ago'],
    [DAY, 'Read 1 day ago'],
    [2 * DAY - 1, 'Read 1 day ago'],
    [8 * DAY, 'Read 8 days ago'],
  ])('%i ms old reads %s', (age, expected) => {
    expect(formatReadTime(ago(age), NOW)).toBe(expected)
  })

  it('treats a Read_Time slightly in the future as just now', () => {
    expect(formatReadTime(ago(-5 * SECOND), new Date(NOW))).toBe('Read just now')
  })

  it('reports an unparsable Read_Time as unknown', () => {
    expect(formatReadTime('not a date', NOW)).toBe('Read time unknown')
  })
})

describe('detailViewState', () => {
  const base = { hasData: false, readAt: null, refreshing: false, error: null, retrying: false }

  it('is loading with no data and no error', () => {
    expect(detailViewState(base)).toEqual({ kind: 'loading', retrying: false })
  })

  it('is an error with Retry when there is no data (R7.3, R7.2)', () => {
    expect(detailViewState({ ...base, error: 'CLI timed out', retrying: true })).toEqual({
      kind: 'error',
      message: 'CLI timed out',
      retrying: true,
    })
  })

  it('keeps the data and warns when a request fails with data on screen (R7.1)', () => {
    expect(detailViewState({ ...base, hasData: true, readAt: ago(MINUTE), error: 'busy' })).toEqual({
      kind: 'ready-with-warning',
      readAt: ago(MINUTE),
      message: 'busy',
      refreshing: false,
      retrying: false,
    })
  })

  it('is ready with no warning once a request succeeds (R7.5)', () => {
    expect(detailViewState({ ...base, hasData: true, readAt: ago(0), refreshing: true })).toEqual({
      kind: 'ready',
      readAt: ago(0),
      refreshing: true,
      retrying: false,
    })
  })
})

describe('withRefreshParam (R3.6)', () => {
  it.each([
    ['/api/environments', '/api/environments?refresh=1'],
    ['/api/data/objects?source=a&target=b', '/api/data/objects?source=a&target=b&refresh=1'],
    ['/api/orgs?', '/api/orgs?refresh=1'],
    ['/api/orgs#top', '/api/orgs?refresh=1#top'],
  ])('%s becomes %s', (url, expected) => {
    expect(withRefreshParam(url)).toBe(expected)
  })
})
