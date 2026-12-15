import { describe, expect, it } from 'vitest'
import { createPairer } from './pair'

const row = (sourceId: string, exact: string, normalized = `n-${exact}`) => ({
  sourceId,
  exact,
  normalized,
})

describe('createPairer', () => {
  it('pairs by exact fingerprint regardless of result order', () => {
    const pairer = createPairer([row('a', 'x'), row('b', 'y')])
    expect(pairer.pair({ exact: 'y', normalized: 'n-y' })).toBe('b')
    expect(pairer.pair({ exact: 'x', normalized: 'n-x' })).toBe('a')
    expect(pairer.remaining()).toEqual([])
  })

  it('pairs identical rows in file order', () => {
    const pairer = createPairer([row('a', 'x'), row('b', 'x'), row('c', 'x')])
    const result = { exact: 'x', normalized: 'n-x' }
    expect([pairer.pair(result), pairer.pair(result), pairer.pair(result)]).toEqual(['a', 'b', 'c'])
    expect(pairer.pair(result)).toBeNull()
  })

  it('falls back to the normalized fingerprint when the exact one misses', () => {
    const pairer = createPairer([row('a', 'true-raw', 'norm'), row('b', 'other', 'n2')])
    expect(pairer.pair({ exact: 'TRUE-raw', normalized: 'norm' })).toBe('a')
    expect(pairer.remaining()).toEqual(['b'])
  })

  it('never pairs a source row twice across the two queues', () => {
    const pairer = createPairer([row('a', 'x', 'n'), row('b', 'y', 'n')])
    expect(pairer.pair({ exact: 'x', normalized: 'n' })).toBe('a')
    // Normalized queue head is 'a', already taken; 'b' is next.
    expect(pairer.pair({ exact: 'zz', normalized: 'n' })).toBe('b')
    expect(pairer.pair({ exact: 'y', normalized: 'n' })).toBeNull()
  })

  it('returns null for unmapped result rows and lists unpaired source ids in file order', () => {
    const pairer = createPairer([row('a', 'x'), row('b', 'y'), row('c', 'z')])
    expect(pairer.pair({ exact: 'q', normalized: 'n-q' })).toBeNull()
    expect(pairer.pair({ exact: 'y', normalized: 'n-y' })).toBe('b')
    expect(pairer.remaining()).toEqual(['a', 'c'])
  })

  it('handles an empty source', () => {
    const pairer = createPairer([])
    expect(pairer.pair({ exact: 'x', normalized: 'n' })).toBeNull()
    expect(pairer.remaining()).toEqual([])
  })
})
