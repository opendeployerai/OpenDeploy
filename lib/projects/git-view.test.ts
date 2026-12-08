import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  GitApiError,
  checkBranchName,
  checkCommit,
  checkIdentity,
  defaultRemoteName,
  describeBranch,
  describeGitFailure,
  diffLineKind,
  requestGitJson,
  syncDisabledReason,
} from './git-view'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('checkIdentity', () => {
  it('requires a name and exactly one @ (R24.5)', () => {
    expect(checkIdentity(' ', 'a@b.c')).toMatchObject({ ok: false, field: 'name' })
    expect(checkIdentity('Ann', 'ab.c')).toMatchObject({ ok: false, field: 'email' })
    expect(checkIdentity('Ann', 'a@b@c')).toMatchObject({ ok: false, field: 'email' })
    expect(checkIdentity(' Ann ', 'a@b.c')).toEqual({ ok: true, name: 'Ann', email: 'a@b.c' })
  })
})

describe('checkCommit', () => {
  it('rejects an empty message and nothing staged (R10.3, R10.4)', () => {
    expect(checkCommit('  ', 1).ok).toBe(false)
    expect(checkCommit('msg', 0).ok).toBe(false)
    expect(checkCommit(' msg ', 2)).toEqual({ ok: true, message: 'msg' })
  })
})

describe('checkBranchName', () => {
  it('rejects blanks and spaces', () => {
    expect(checkBranchName('').ok).toBe(false)
    expect(checkBranchName('a b').ok).toBe(false)
    expect(checkBranchName(' feature/x ')).toEqual({ ok: true, name: 'feature/x' })
  })
})

describe('describeBranch', () => {
  it('shows upstream and ahead/behind, or no upstream (R9.1)', () => {
    const base = { currentBranch: 'main', upstream: 'origin/main', ahead: 2, behind: 1, hasCommits: true }
    expect(describeBranch(base)).toBe('main · tracking origin/main · 2 ahead · 1 behind')
    expect(describeBranch({ ...base, upstream: null, hasCommits: false })).toBe('main · no commits yet · no upstream')
  })
})

describe('remote helpers', () => {
  it('disables sync with no Remote and prefers origin (R11.6)', () => {
    expect(syncDisabledReason(false)).not.toBeNull()
    expect(syncDisabledReason(true)).toBeNull()
    const r = (name: string) => ({ name, fetchUrl: null, pushUrl: null })
    expect(defaultRemoteName([r('up'), r('origin')])).toBe('origin')
    expect(defaultRemoteName([])).toBeNull()
  })
})

describe('diffLineKind', () => {
  it('classifies unified diff lines', () => {
    expect(diffLineKind('+++ b/x')).toBe('meta')
    expect(diffLineKind('@@ -1 +1 @@')).toBe('hunk')
    expect(diffLineKind('+a')).toBe('add')
    expect(diffLineKind('-a')).toBe('remove')
    expect(diffLineKind(' a')).toBe('context')
  })
})

describe('requestGitJson and describeGitFailure', () => {
  it('keeps files and missing from an error body', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({ error: 'Conflicts.', code: 'conflict', files: ['a.cls', 3], missing: ['name'] }, { status: 409 }),
      ),
    )
    const error = await requestGitJson('/x', { method: 'POST' }, 'fb').catch((e: unknown) => e)
    expect(error).toBeInstanceOf(GitApiError)
    expect(describeGitFailure(error, 'fb')).toMatchObject({ code: 'conflict', message: 'Conflicts.', files: ['a.cls'] })
  })

  it('flags identity and upstream needs, and falls back for plain errors', () => {
    expect(describeGitFailure(new GitApiError('x', 409, { code: 'identity_required' }), 'fb').needsIdentity).toBe(true)
    expect(describeGitFailure(new GitApiError('x', 409, { code: 'no_upstream' }), 'fb').needsUpstream).toBe(true)
    expect(describeGitFailure(new GitApiError(' ', 409, { code: 'dirty_tree' }), 'fb').message).toMatch(/uncommitted/)
    expect(describeGitFailure('nope', 'fb').message).toBe('fb')
  })

  it('returns the body on success', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ a: 1 })))
    await expect(requestGitJson('/x')).resolves.toEqual({ a: 1 })
  })
})
