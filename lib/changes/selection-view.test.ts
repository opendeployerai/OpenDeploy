import { describe, expect, it } from 'vitest'

import type { SourceChange } from '../deployment-types'
import {
  changeIdSegment,
  describeListingSource,
  isSelectable,
  LISTING_ERROR_FALLBACK,
  selectableIds,
  toListingError,
} from './selection-view'

function change(id: string, kind: SourceChange['kind'] = 'changed'): SourceChange {
  const [type, name] = id.split(':')
  return { id, type, name, modifiedBy: 'Ada', lastModified: '2026-01-01T00:00:00.000Z', kind }
}

describe('selectable changes (Req 7.8)', () => {
  it('excludes deletions and keeps list order', () => {
    const changes = [
      change('ApexClass:B'),
      change('ApexClass:Gone', 'deleted'),
      change('LightningComponentBundle:a/b'),
    ]
    expect(isSelectable(changes[1])).toBe(false)
    expect(selectableIds(changes)).toEqual(['ApexClass:B', 'LightningComponentBundle:a/b'])
  })
})

describe('describeListingSource (Req 7.1, 7.2)', () => {
  it('names source tracking', () => {
    expect(describeListingSource({ tracking: true, windowDays: 30 })).toBe('Source tracking')
  })

  it('names the window when the org is untracked', () => {
    expect(describeListingSource({ tracking: false, windowDays: 30 })).toBe(
      'Recently modified in the last 30 days',
    )
    expect(describeListingSource({ tracking: false, windowDays: 1 })).toBe(
      'Recently modified in the last 1 day',
    )
  })
})

describe('toListingError (Req 7.11)', () => {
  it('keeps the CLI message and the install link only when the CLI is missing', () => {
    expect(
      toListingError({ error: 'Not installed', code: 'cli_not_installed', installUrl: 'https://x.test' }),
    ).toEqual({ message: 'Not installed', installUrl: 'https://x.test' })
    expect(
      toListingError({ error: 'INVALID_SESSION_ID', code: 'cli_command_failed', installUrl: 'https://x.test' }),
    ).toEqual({ message: 'INVALID_SESSION_ID', installUrl: null })
  })

  it('falls back for unreadable bodies', () => {
    expect(toListingError(null)).toEqual({ message: LISTING_ERROR_FALLBACK, installUrl: null })
    expect(toListingError({ error: '  ' })).toEqual({ message: LISTING_ERROR_FALLBACK, installUrl: null })
  })
})

describe('changeIdSegment', () => {
  it('encodes ":" and "/" so the id stays one path segment', () => {
    const segment = changeIdSegment('LightningComponentBundle:folder/cmp')
    expect(segment).toBe('LightningComponentBundle%3Afolder%2Fcmp')
    expect(decodeURIComponent(segment)).toBe('LightningComponentBundle:folder/cmp')
  })
})
