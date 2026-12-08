import { describe, expect, it } from 'vitest'
import {
  featureBranchName,
  hasReservedPrefix,
  isValidBranchName,
  isValidRemoteName,
  promotionBranchName,
  RESERVED_BRANCH_PREFIXES,
  validateRemoteUrl,
} from './refs'

describe('isValidBranchName', () => {
  it.each([
    'main',
    'dev1',
    'feature/US-0001',
    'promotion/P0001-uat',
    'a-',
    'a@b',
    'x@',
    'a{b',
    'foo.lock.x',
    'refs/heads/x',
    'é',
  ])('accepts %j', (name) => {
    expect(isValidBranchName(name)).toEqual({ ok: true })
  })

  it.each([
    '',
    '-a',
    '--force',
    '@',
    'HEAD',
    'a..b',
    'a b',
    'a~1',
    'a^',
    'a:b',
    'a?',
    'a*',
    'a[b',
    'a\\b',
    'a\tb',
    'a\x7f',
    '/a',
    'a/',
    'a//b',
    'a.',
    '.a',
    'a/.b',
    '.lock',
    'a.lock',
    'a.lock/b',
    'a/b.lock',
    'a@{b',
    '@{-1}',
  ])('rejects %j with a reason', (name) => {
    const result = isValidBranchName(name)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason.length).toBeGreaterThan(0)
  })
})

describe('isValidRemoteName', () => {
  it.each(['origin', 'upstream', 'my_remote.2', 'a-b', '.x'])('accepts %j', (name) => {
    expect(isValidRemoteName(name)).toEqual({ ok: true })
  })

  it.each(['', '-origin', 'a/b', 'a b', 'a:b', 'orígin'])('rejects %j', (name) => {
    expect(isValidRemoteName(name).ok).toBe(false)
  })
})

describe('reserved prefixes and derived branch names', () => {
  it('reserves feature/ and promotion/', () => {
    expect(RESERVED_BRANCH_PREFIXES).toEqual(['feature/', 'promotion/'])
    expect(hasReservedPrefix('feature/US-0001')).toBe(true)
    expect(hasReservedPrefix('promotion/P0001-uat')).toBe(true)
    expect(hasReservedPrefix('main')).toBe(false)
    expect(hasReservedPrefix('features/x')).toBe(false)
    expect(hasReservedPrefix('feature')).toBe(false)
  })

  it('derives feature and promotion branch names', () => {
    expect(featureBranchName('US-0001')).toBe('feature/US-0001')
    expect(promotionBranchName('P0001', 'uat')).toBe('promotion/P0001-uat')
    expect(isValidBranchName(featureBranchName('US-0001')).ok).toBe(true)
    expect(isValidBranchName(promotionBranchName('P0001', 'uat')).ok).toBe(true)
  })
})

describe('validateRemoteUrl', () => {
  const real = { allowFile: false }
  const sample = { allowFile: true }

  it.each([
    ['https://github.com/org/repo.git', 'https'],
    ['https://user:token@github.com/org/repo.git', 'https'],
    ['ssh://git@github.com/org/repo.git', 'ssh'],
    ['ssh://git@host:2222/repo.git', 'ssh'],
    ['git@github.com:org/repo.git', 'scp'],
  ] as const)('accepts %j as %s', (url, kind) => {
    expect(validateRemoteUrl(url, real)).toEqual({ ok: true, kind })
  })

  it('accepts file:// only when allowFile is true', () => {
    const url = 'file:///C:/Users/me/.opendeploy/sample/remote.git'
    expect(validateRemoteUrl(url, sample)).toEqual({ ok: true, kind: 'file' })
    expect(validateRemoteUrl(url, real).ok).toBe(false)
  })

  it.each([
    '',
    'http://github.com/org/repo.git',
    'git://github.com/org/repo.git',
    'ext::sh -c touch% /tmp/pwned',
    'ext::sh',
    '-uhttps://x',
    'ssh://-oProxyCommand=calc/repo',
    'ssh://-user@host/repo',
    '/local/path/repo.git',
    'C:\\repos\\repo.git',
    '../repo.git',
    'https://github.com/org/repo .git',
    'https://github.com/org/\nrepo',
    '-user@host:repo',
    'user@-host:repo',
    'host:repo',
    'file://',
  ])('rejects %j', (url) => {
    // Use allowFile: true so file:// gating is not the reason for rejection.
    expect(validateRemoteUrl(url, sample).ok).toBe(false)
  })
})
