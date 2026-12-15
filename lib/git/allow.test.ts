import { describe, expect, it } from 'vitest'
import { checkGitArgs, isForbiddenFlag } from './allow'

const ok = { ok: true }

describe('checkGitArgs: commands OpenDeployer uses', () => {
  it.each([
    [['init', '-b', 'main']],
    [['clone', 'https://example.com/repo.git', 'dest']],
    [['config', '--get', 'user.name']],
    [['config', '--local', 'user.email', 'a@b.c']],
    [['config', '--get-regexp', '^remote\\.']],
    [['rev-parse', '--abbrev-ref', 'HEAD']],
    [['status', '--porcelain=v2', '-z', '--branch']],
    [['branch', 'int', 'main']],
    [['branch', '-d', 'feature/US-0001']],
    [['switch', '-c', 'feature/US-0001', 'main']],
    [['switch', 'dev1']],
    [['add', '--', 'force-app/main/default/classes/A.cls']],
    [['restore', '--staged', '--', 'a.txt']],
    [['commit', '-m', 'US-0001 into P-0001']],
    [['diff', '-z', '--staged', '--', 'a.txt']],
    [['diff', 'main', 'int', '--', 'force-app']],
    [['fetch', 'origin']],
    [['pull', '--ff-only']],
    [['push']],
    [['push', '--set-upstream', 'origin', 'dev1']],
    [['for-each-ref', '--format=%(refname:short)', 'refs/heads']],
    [['check-ref-format', '--branch', 'feature/x']],
    [['log', '--oneline', '-n', '5']],
    [['remote', 'add', 'origin', 'file:///tmp/remote.git']],
    [['merge', '--no-ff', '-m', 'US-0001 into P-0001', 'feature/US-0001']],
    [['merge', '--abort']],
    [['merge-base', '--is-ancestor', 'feature/US-0001', 'promotion/P-0001']],
    [['rev-list', '--count', 'main..int']],
    [['worktree', 'add', '/data/worktrees/p1/P-0001', 'promotion/P-0001']],
    [['worktree', 'remove', '/data/worktrees/p1/P-0001']],
    [['worktree', 'prune']],
  ])('accepts %j', (args) => {
    expect(checkGitArgs(args)).toEqual(ok)
  })
})

describe('checkGitArgs: R8.8 forbidden operations', () => {
  it.each([
    [['reset', '--hard'], 'forbidden_subcommand'],
    [['reset', 'HEAD', '--', 'a.txt'], 'forbidden_subcommand'],
    [['rebase', 'main'], 'forbidden_subcommand'],
    [['filter-branch', '--tree-filter', 'x'], 'forbidden_subcommand'],
    [['clean', '-fd'], 'forbidden_subcommand'],
    [['stash'], 'forbidden_subcommand'],
    [['push', '--force'], 'forbidden_flag'],
    [['push', '-f'], 'forbidden_flag'],
    [['push', '--force-with-lease'], 'forbidden_flag'],
    [['push', 'origin', '--delete', 'dev1'], 'forbidden_flag'],
    [['merge', '--squash', 'feature/US-0001'], 'forbidden_flag'],
    [['branch', '-D', 'feature/US-0001'], 'forbidden_flag'],
    [['switch', '--discard-changes', 'main'], 'forbidden_flag'],
    [['worktree', 'remove', '--force', '/data/worktrees/p1/P-0001'], 'forbidden_flag'],
  ])('rejects %j as %s', (args, reason) => {
    expect(checkGitArgs(args)).toMatchObject({ ok: false, reason })
  })

  it('rejects a forbidden flag or subcommand at any position', () => {
    expect(checkGitArgs(['push', 'origin', 'dev1', '--force'])).toMatchObject({ ok: false, reason: 'forbidden_flag' })
    expect(checkGitArgs(['status', 'x', 'y', '--hard'])).toMatchObject({ ok: false, reason: 'forbidden_flag' })
    expect(checkGitArgs(['log', 'a', 'rebase'])).toMatchObject({ ok: false, reason: 'forbidden_subcommand' })
  })

  it('rejects an empty list and unknown subcommands by default', () => {
    expect(checkGitArgs([])).toMatchObject({ ok: false, reason: 'subcommand_not_allowed' })
    expect(checkGitArgs(['checkout', 'main'])).toMatchObject({ ok: false, reason: 'subcommand_not_allowed' })
    expect(checkGitArgs(['-c', 'core.sshCommand=evil', 'status'])).toMatchObject({
      ok: false,
      reason: 'subcommand_not_allowed',
    })
    expect(checkGitArgs(['cherry-pick', 'abc'])).toMatchObject({ ok: false, reason: 'subcommand_not_allowed' })
  })
})

describe('checkGitArgs: alternate spellings and dangerous modes', () => {
  it.each([
    [['push', '--force-with-lease=origin/main']],
    [['push', '--forc']],
    [['push', '-fu', 'origin', 'dev1']],
    [['branch', '-dD', 'x']],
    [['switch', '-C', 'int', 'main']],
    [['switch', '--force-create', 'int']],
    [['branch', '-M', 'old', 'new']],
    [['worktree', 'add', '-B', 'promotion/P-0001', '/data/wt']],
    [['restore', '--', 'a.txt']],
    [['restore', '--staged', '--worktree', '--', 'a.txt']],
  ])('rejects %j', (args) => {
    expect(checkGitArgs(args)).toMatchObject({ ok: false, reason: 'forbidden_flag' })
  })
})

describe('isForbiddenFlag', () => {
  it('does not flag the -- separator or ordinary options', () => {
    for (const arg of ['--', '--no-ff', '--ff-only', '--format=%(refname)', '--staged', '-d', '-c', '-z', 'main']) {
      expect(isForbiddenFlag(arg)).toBe(false)
    }
  })
})
