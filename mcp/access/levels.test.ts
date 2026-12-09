import { describe, expect, it } from 'vitest'
import { LEVEL_ORDER, lowest, rank, type AgentAccessLevel } from './levels'

describe('rank', () => {
  it('follows off < read-only < non-production < full-with-approval', () => {
    expect(LEVEL_ORDER.map(rank)).toEqual([0, 1, 2, 3])
  })

  it('throws on a value that is not a level', () => {
    expect(() => rank('admin' as AgentAccessLevel)).toThrow(/Unknown Agent_Access_Level/)
  })
})

describe('lowest', () => {
  it('returns full-with-approval for an empty list', () => {
    expect(lowest([])).toBe('full-with-approval')
  })

  it('returns the single level for a one-item list', () => {
    expect(lowest(['non-production'])).toBe('non-production')
  })

  it('returns the minimum regardless of order', () => {
    expect(lowest(['full-with-approval', 'read-only', 'non-production'])).toBe('read-only')
    expect(lowest(['non-production', 'full-with-approval'])).toBe('non-production')
  })

  it('returns off whenever any level is off', () => {
    expect(lowest(['full-with-approval', 'off', 'read-only'])).toBe('off')
  })
})
