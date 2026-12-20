import { describe, expect, it } from 'vitest'
import {
  buildRetrieveBody,
  changeHeading,
  countByClass,
  describeBaseline,
  filterChanges,
  formatRelativeTime,
  summarizeChanges,
  toggleId,
} from './project-detail-view'

describe('formatRelativeTime', () => {
  const now = Date.parse('2026-12-01T12:00:00.000Z')
  it('reads just now, minutes, hours, and days, rounding down', () => {
    expect(formatRelativeTime('2026-12-01T11:59:30.000Z', now)).toBe('just now')
    expect(formatRelativeTime('2026-12-01T12:00:05.000Z', now)).toBe('just now')
    expect(formatRelativeTime('2026-12-01T11:59:00.000Z', now)).toBe('1 minute ago')
    expect(formatRelativeTime('2026-12-01T11:01:00.000Z', now)).toBe('59 minutes ago')
    expect(formatRelativeTime('2026-12-01T10:00:00.000Z', now)).toBe('2 hours ago')
    expect(formatRelativeTime('2026-11-28T12:00:00.000Z', now)).toBe('3 days ago')
  })
  it('falls back to the raw text for a bad date', () => {
    expect(formatRelativeTime('soon', now)).toBe('soon')
  })
})

describe('changeHeading', () => {
  it('names a component and an unrecognized file', () => {
    expect(changeHeading({ id: 'ApexClass:Foo', type: 'ApexClass', fullName: 'Foo' })).toBe('ApexClass: Foo')
    expect(changeHeading({ id: 'unknown:force-app/x.txt', type: 'unknown', fullName: 'x' })).toBe(
      'Unrecognized file: force-app/x.txt',
    )
  })
})

describe('summarizeChanges', () => {
  it('counts by class and handles none', () => {
    const changes = [{ class: 'added' as const }, { class: 'modified' as const }, { class: 'modified' as const }]
    expect(countByClass(changes)).toEqual({ added: 1, modified: 2, deleted: 0 })
    expect(summarizeChanges(changes)).toBe('3 components changed: 1 added, 2 modified, 0 deleted')
    expect(summarizeChanges([])).toBe('No local changes.')
  })
})

describe('describeBaseline', () => {
  it('describes both baselines', () => {
    expect(describeBaseline({ kind: 'working_tree', currentBranch: 'main', hasCommits: true })).toContain('on main')
    expect(describeBaseline({ kind: 'working_tree', currentBranch: null, hasCommits: false })).toContain('no commits')
    expect(describeBaseline({ kind: 'retrieve_snapshot', sourceLabel: 'Dev', finishedAt: 'x' })).toContain('from Dev')
  })
})

describe('picker helpers', () => {
  it('toggles ids and filters', () => {
    expect(toggleId(['a'], 'b')).toEqual(['a', 'b'])
    expect(toggleId(['a', 'b'], 'a')).toEqual(['b'])
    const items = [
      { id: 'ApexClass:Foo', type: 'ApexClass', name: 'Foo' },
      { id: 'Flow:Bar', type: 'Flow', name: 'Bar' },
    ]
    expect(filterChanges(items, ' flow ')).toEqual([items[1]])
    expect(filterChanges(items, '')).toEqual(items)
  })

  it('requires an environment and a selection', () => {
    expect(buildRetrieveBody(null, ['a'])).toMatchObject({ ok: false })
    expect(buildRetrieveBody('e', [])).toMatchObject({ ok: false })
    expect(buildRetrieveBody('e', ['a'])).toEqual({ ok: true, body: { sourceEnvId: 'e', changeIds: ['a'] } })
  })
})
