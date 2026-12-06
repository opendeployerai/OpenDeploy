import { describe, expect, it } from 'vitest'
import { buildChangeDiffs } from './change-diff'
import { diffLines } from './line-diff'
import { toSideBySideRows } from './side-by-side'
import { getSourceChanges } from './source-org'

describe('diffLines', () => {
  it('marks unchanged, removed and added lines', () => {
    expect(diffLines(['a', 'b', 'c'], ['a', 'x', 'c'])).toEqual([
      { kind: 'same', text: 'a' },
      { kind: 'removed', text: 'b' },
      { kind: 'added', text: 'x' },
      { kind: 'same', text: 'c' },
    ])
  })

  it('treats an empty before as all additions', () => {
    expect(diffLines([], ['a', 'b']).map((line) => line.kind)).toEqual(['added', 'added'])
  })

  it('treats an empty after as all removals', () => {
    expect(diffLines(['a', 'b'], []).map((line) => line.kind)).toEqual(['removed', 'removed'])
  })
})

describe('toSideBySideRows', () => {
  it('pairs a removal with the addition that replaced it', () => {
    const rows = toSideBySideRows(diffLines(['a', 'b', 'c'], ['a', 'x', 'c']))

    expect(rows).toHaveLength(3)
    expect(rows[1]).toEqual({
      left: { lineNumber: 2, text: 'b', kind: 'removed' },
      right: { lineNumber: 2, text: 'x', kind: 'added' },
    })
  })

  it('leaves the other side empty when a run is uneven', () => {
    const rows = toSideBySideRows(diffLines(['a'], ['a', 'b', 'c']))

    expect(rows.slice(1)).toEqual([
      { left: null, right: { lineNumber: 2, text: 'b', kind: 'added' } },
      { left: null, right: { lineNumber: 3, text: 'c', kind: 'added' } },
    ])
  })
})

describe('buildChangeDiffs', () => {
  const statusOf = (changeId: string, source: 'dev' | 'qa', target: 'qa' | 'uat') => {
    const change = getSourceChanges(source).find((candidate) => candidate.id === changeId)!
    return buildChangeDiffs([change], source, target)[0].status
  }

  it('classifies each change against the target org', () => {
    expect(statusOf('dev-opp-stage-handler', 'dev', 'qa')).toBe('modified')
    expect(statusOf('dev-stage-tracker', 'dev', 'qa')).toBe('new')
    expect(statusOf('qa-account-validator', 'qa', 'uat')).toBe('unchanged')
    expect(statusOf('dev-opp-stage-flow', 'dev', 'qa')).toBe('not-comparable')
  })
})
