import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile, rename } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parseStatusV2, renderStatusV2, type WorkingTreeStatus } from './status'

const OID = 'a'.repeat(40)

describe('parseStatusV2', () => {
  it('parses branch headers, upstream, and ahead/behind', () => {
    const text =
      `# branch.oid ${OID}\0# branch.head main\0# branch.upstream origin/main\0# branch.ab +2 -1\0`
    expect(parseStatusV2(text)).toEqual({
      currentBranch: 'main',
      upstream: 'origin/main',
      ahead: 2,
      behind: 1,
      hasCommits: true,
      staged: [],
      changed: [],
      untracked: [],
    })
  })

  it('maps the unborn (initial) header to hasCommits false and keeps the file lists (R9.5)', () => {
    const text =
      `# branch.oid (initial)\0# branch.head main\0` +
      `1 A. N... 000000 100644 100644 ${'0'.repeat(40)} ${OID} force-app/a.cls\0` +
      `? notes.txt\0`
    const s = parseStatusV2(text)
    expect(s.hasCommits).toBe(false)
    expect(s.currentBranch).toBe('main')
    expect(s.staged).toEqual([{ path: 'force-app/a.cls', index: 'A', worktree: ' ', kind: 'tracked' }])
    expect(s.untracked).toEqual([{ path: 'notes.txt', index: '?', worktree: '?', kind: 'untracked' }])
  })

  it('reports a detached HEAD as a null branch', () => {
    expect(parseStatusV2(`# branch.oid ${OID}\0# branch.head (detached)\0`).currentBranch).toBeNull()
  })

  it('splits ordinary entries into staged and changed lists, keeping spaces in paths', () => {
    const text =
      `# branch.oid ${OID}\0# branch.head dev\0` +
      `1 M. N... 100644 100644 100644 ${OID} ${OID} staged only.cls\0` +
      `1 .M N... 100644 100644 100644 ${OID} ${OID} worktree only.cls\0` +
      `1 MD N... 100644 100644 100644 ${OID} ${OID} both.cls\0`
    const s = parseStatusV2(text)
    expect(s.staged.map((f) => [f.path, f.index, f.worktree])).toEqual([
      ['both.cls', 'M', 'D'],
      ['staged only.cls', 'M', ' '],
    ])
    expect(s.changed.map((f) => [f.path, f.index, f.worktree])).toEqual([
      ['both.cls', 'M', 'D'],
      ['worktree only.cls', ' ', 'M'],
    ])
  })

  it('reads a rename pair as path plus origPath', () => {
    const text =
      `# branch.oid ${OID}\0# branch.head main\0` +
      `2 R. N... 100644 100644 100644 ${OID} ${OID} R100 new name.cls\0old name.cls\0` +
      `? z.txt\0`
    const s = parseStatusV2(text)
    expect(s.staged).toEqual([
      { path: 'new name.cls', origPath: 'old name.cls', index: 'R', worktree: ' ', kind: 'tracked' },
    ])
    expect(s.untracked.map((f) => f.path)).toEqual(['z.txt'])
  })

  it('puts unmerged entries in changed and drops ignored entries', () => {
    const text =
      `# branch.oid ${OID}\0# branch.head main\0` +
      `u UU N... 100644 100644 100644 100644 ${OID} ${OID} ${OID} conflict é.cls\0` +
      `! build/out.log\0`
    const s = parseStatusV2(text)
    expect(s.changed).toEqual([{ path: 'conflict é.cls', index: 'U', worktree: 'U', kind: 'tracked' }])
    expect(s.staged).toEqual([])
    expect(s.untracked).toEqual([])
  })

  it('returns empty lists for empty output', () => {
    const s = parseStatusV2('')
    expect(s.staged).toEqual([])
    expect(s.changed).toEqual([])
    expect(s.untracked).toEqual([])
  })
})

describe('renderStatusV2', () => {
  it('round-trips a model with every entry kind', () => {
    const model: WorkingTreeStatus = {
      currentBranch: 'feature/S0001',
      upstream: 'origin/feature/S0001',
      ahead: 3,
      behind: 0,
      hasCommits: true,
      staged: [
        { path: 'a b.cls', index: 'M', worktree: 'M', kind: 'tracked' },
        { path: 'new.cls', index: 'R', worktree: ' ', kind: 'tracked', origPath: 'old.cls' },
      ],
      changed: [
        { path: 'a b.cls', index: 'M', worktree: 'M', kind: 'tracked' },
        { path: 'c.cls', index: 'A', worktree: 'A', kind: 'tracked' },
      ],
      untracked: [{ path: 'ünï.txt', index: '?', worktree: '?', kind: 'untracked' }],
    }
    expect(parseStatusV2(renderStatusV2(model, { ignored: ['tmp.log'] }))).toEqual(model)
  })

  it('round-trips an unborn branch', () => {
    const model: WorkingTreeStatus = {
      currentBranch: 'main',
      upstream: null,
      ahead: 0,
      behind: 0,
      hasCommits: false,
      staged: [],
      changed: [],
      untracked: [{ path: 'x', index: '?', worktree: '?', kind: 'untracked' }],
    }
    const text = renderStatusV2(model)
    expect(text.startsWith('# branch.oid (initial)\0')).toBe(true)
    expect(parseStatusV2(text)).toEqual(model)
  })
})

function hasGit(): boolean {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

describe.runIf(hasGit())('parseStatusV2 against real git output', () => {
  let dir: string | null = null
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true })
    dir = null
  })

  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'core.autocrlf=false', ...args],
      { cwd, encoding: 'utf8' },
    )
  const status = (cwd: string) =>
    parseStatusV2(
      git(cwd, '-c', 'core.quotepath=off', 'status', '--porcelain=v2', '-z', '--branch', '--untracked-files=all'),
    )

  it('reads an unborn repo and a repo with staged, changed, renamed, and untracked files', async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'od-status-'))
    git(dir, 'init', '-q', '-b', 'main')
    await writeFile(path.join(dir, 'a.txt'), 'a\n')
    await writeFile(path.join(dir, 'old name.txt'), 'rename me\n')
    git(dir, 'add', '--', 'a.txt')

    const unborn = status(dir)
    expect(unborn.hasCommits).toBe(false)
    expect(unborn.currentBranch).toBe('main')
    expect(unborn.staged.map((f) => [f.path, f.index])).toEqual([['a.txt', 'A']])
    expect(unborn.untracked.map((f) => f.path)).toEqual(['old name.txt'])

    git(dir, 'add', '-A')
    git(dir, 'commit', '-q', '-m', 'init')
    await writeFile(path.join(dir, 'a.txt'), 'changed\n')
    await rename(path.join(dir, 'old name.txt'), path.join(dir, 'new näme.txt'))
    git(dir, 'add', '-A', '--', 'old name.txt', 'new näme.txt')
    await writeFile(path.join(dir, 'u.txt'), 'u\n')

    const s = status(dir)
    expect(s.hasCommits).toBe(true)
    expect(s.currentBranch).toBe('main')
    expect(s.upstream).toBeNull()
    expect(s.staged).toEqual([
      { path: 'new näme.txt', origPath: 'old name.txt', index: 'R', worktree: ' ', kind: 'tracked' },
    ])
    expect(s.changed).toEqual([{ path: 'a.txt', index: ' ', worktree: 'M', kind: 'tracked' }])
    expect(s.untracked.map((f) => f.path)).toEqual(['u.txt'])
  })
})
