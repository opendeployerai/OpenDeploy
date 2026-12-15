import { describe, expect, it } from 'vitest'
import { cleanupDiff, planDeletion, type ListedOrg } from './deletion'

const scratch = (username: string): ListedOrg => ({ username, isScratch: true })
const nonScratch = (username: string): ListedOrg => ({ username, isScratch: false })

describe('planDeletion', () => {
  const orgList = [nonScratch('hub@example.com'), scratch('test-abc@example.com')]

  it('plans a CLI delete when the username is in sf org list (R7.2)', () => {
    expect(planDeletion({ username: 'test-abc@example.com', recordId: '0Hn000000000001AAA' }, orgList)).toEqual({
      kind: 'cli',
      org: 'test-abc@example.com',
    })
  })

  it('matches usernames case-insensitively and uses the listed spelling', () => {
    expect(planDeletion({ username: 'Test-ABC@Example.com', recordId: null }, orgList)).toEqual({
      kind: 'cli',
      org: 'test-abc@example.com',
    })
  })

  it('plans a record delete when the org is not authorized locally (R7.3)', () => {
    expect(planDeletion({ username: 'gone@example.com', recordId: '0Hn000000000002AAA' }, orgList)).toEqual({
      kind: 'record',
      recordId: '0Hn000000000002AAA',
    })
  })

  it('returns not_found when the org is neither listed nor has a record id', () => {
    expect(planDeletion({ username: 'gone@example.com', recordId: null }, orgList)).toEqual({ kind: 'not_found' })
    expect(planDeletion({ username: 'gone@example.com', recordId: '' }, [])).toEqual({ kind: 'not_found' })
  })
})

describe('cleanupDiff', () => {
  it('returns scratch usernames present before and absent after (R7.9)', () => {
    const before = [scratch('a@x.com'), scratch('b@x.com'), nonScratch('prod@x.com'), scratch('c@x.com')]
    const after = [scratch('b@x.com')]
    expect(cleanupDiff(before, after)).toEqual(['a@x.com', 'c@x.com'])
  })

  it('ignores non-scratch orgs that disappeared', () => {
    expect(cleanupDiff([nonScratch('prod@x.com')], [])).toEqual([])
  })

  it('ignores orgs that only appear after', () => {
    expect(cleanupDiff([], [scratch('new@x.com')])).toEqual([])
  })

  it('compares case-insensitively and removes duplicates', () => {
    const before = [scratch('A@x.com'), scratch('a@x.com'), scratch('Keep@x.com')]
    const after = [scratch('keep@x.com')]
    expect(cleanupDiff(before, after)).toEqual(['A@x.com'])
  })

  it('returns an empty list when nothing was removed', () => {
    const list = [scratch('a@x.com')]
    expect(cleanupDiff(list, list)).toEqual([])
  })
})
