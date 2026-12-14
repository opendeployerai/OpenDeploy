import { describe, expect, it } from 'vitest'
import { compareChange } from '../salesforce/compare'
import {
  diffFileMaps,
  filesOfSide,
  orderVersions,
  originLabel,
  toggleVersion,
  trackComponentUpdate,
  withLive,
} from './comparison-view'
import type { HistoryVersion } from './tracker'

const version = (commit: string): HistoryVersion => ({
  commit,
  committedAt: '2026-03-04T10:42:00.000Z',
  subject: 'Sync',
  users: [],
  files: [],
})

describe('originLabel', () => {
  it('labels each origin kind', () => {
    expect(originLabel({ kind: 'history', syncedAt: 'x' }, () => '10:42')).toBe('History · synced 10:42')
    expect(originLabel({ kind: 'live', reason: 'timed out' })).toBe('Live')
    expect(originLabel({ kind: 'project' })).toBe('Project files')
  })
})

describe('withLive', () => {
  it('adds live=1 only when live', () => {
    expect(withLive('/a', false)).toBe('/a')
    expect(withLive('/a', true)).toBe('/a?live=1')
    expect(withLive('/a?target=b', true)).toBe('/a?target=b&live=1')
  })
})

describe('filesOfSide', () => {
  it('rebuilds both sides of a comparison', () => {
    const source = new Map([
      ['a.cls', 'one\ntwo\nthree'],
      ['new.cls', ''],
    ])
    const target = new Map([
      ['a.cls', 'one\n2\nthree\n'],
      ['old.cls', 'gone'],
    ])
    const { files } = compareChange(source, target)
    expect(filesOfSide(files, 'source')).toEqual(source)
    expect(filesOfSide(files, 'target')).toEqual(target)
  })
})

describe('diffFileMaps', () => {
  it('matches compareChange file statuses and lines', () => {
    const before = new Map([
      ['a', 'x\ny'],
      ['b', 'same'],
      ['gone', 'z'],
    ])
    const after = new Map([
      ['a', 'x\nY'],
      ['b', 'same'],
      ['added', 'n'],
    ])
    expect(diffFileMaps(before, after)).toEqual(compareChange(after, before).files)
  })
})

describe('version selection', () => {
  it('keeps at most two versions and orders them older to newer', () => {
    let selected = toggleVersion([], 'c1')
    selected = toggleVersion(selected, 'c3')
    selected = toggleVersion(selected, 'c2')
    expect(selected).toEqual(['c3', 'c2'])
    expect(toggleVersion(selected, 'c3')).toEqual(['c2'])

    const versions = [version('c1'), version('c2'), version('c3')]
    expect(orderVersions(versions, ['c1', 'c3'])).toEqual({ older: versions[2], newer: versions[0] })
    expect(orderVersions(versions, ['c1'])).toBeNull()
  })
})

describe('trackComponentUpdate', () => {
  it('adds an untracked component and turns tracking on', () => {
    const body = trackComponentUpdate(
      { intervalMinutes: 30, selection: { all: false, types: ['Flow'], components: [] } },
      'ApexClass:Foo',
    )
    expect(body).toEqual({
      enabled: true,
      intervalMinutes: 30,
      selection: { all: false, types: ['Flow'], components: ['ApexClass:Foo'] },
    })
  })

  it('leaves a selection that already covers the component unchanged', () => {
    const selection = { all: false, types: ['ApexClass'], components: [] }
    expect(trackComponentUpdate({ intervalMinutes: 30, selection }, 'ApexClass:Foo').selection).toBe(selection)
  })
})
