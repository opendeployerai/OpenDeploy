import { appendFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { resetConfigForTests } from '@/lib/config'
import { REDACTED } from '@/lib/salesforce/redact'
import { getGitLocation, resetGitLocationForTests } from './locate'
import { classifyGitFailure, gitEnv, runGit, setGitRootsResolver } from './runner'

const savedGitPath = process.env.OPENDEPLOY_GIT_PATH
let base: string
let repo: string
let plain: string

function useGitPath(value: string | undefined): void {
  if (value === undefined) delete process.env.OPENDEPLOY_GIT_PATH
  else process.env.OPENDEPLOY_GIT_PATH = value
  resetConfigForTests()
  resetGitLocationForTests()
}

beforeAll(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'opendeploy-git-runner-')))
  repo = path.join(base, 'repo')
  plain = path.join(base, 'plain')
  await mkdir(repo)
  await mkdir(plain)
  setGitRootsResolver(async () => [repo, plain])
  useGitPath(savedGitPath)
  const init = await runGit({ args: ['init', '-b', 'main'], cwd: repo, class: 'local' })
  expect(init.ok).toBe(true)
})

beforeEach(() => useGitPath(savedGitPath))

afterEach(() => setGitRootsResolver(async () => [repo, plain]))

afterAll(async () => {
  setGitRootsResolver(null)
  useGitPath(savedGitPath)
  await rm(base, { recursive: true, force: true })
})

describe('runGit', () => {
  it('passes shell metacharacters to git literally, with no shell', async () => {
    const args = ['a b', 'x&y', 'p|q', 'r;s', '$HOME', '%PATH%', '`id`', '"quoted"', '>out.txt']
    const res = await runGit({ args: ['rev-parse', '--sq-quote', ...args], cwd: repo, class: 'local' })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.stdout.trim()).toBe(args.map((a) => `'${a}'`).join(' '))
  })

  it('applies the core.quotepath and color.ui base flags', async () => {
    const quote = await runGit({ args: ['config', '--get', 'core.quotepath'], cwd: repo, class: 'local' })
    const color = await runGit({ args: ['config', '--get', 'color.ui'], cwd: repo, class: 'local' })
    expect(quote.ok && quote.stdout.trim()).toBe('off')
    expect(color.ok && color.stdout.trim()).toBe('false')
  })

  it('redacts remote URL credentials in output', async () => {
    const add = await runGit({
      args: ['remote', 'add', 'origin', 'https://user:s3cret@example.com/org/repo.git'],
      cwd: repo,
      class: 'local',
    })
    expect(add.ok).toBe(true)
    const res = await runGit({ args: ['config', '--get', 'remote.origin.url'], cwd: repo, class: 'local' })
    expect(res.ok && res.stdout.trim()).toBe(`https://${REDACTED}@example.com/org/repo.git`)
  })

  it('kills a command that outlives its timeout and reports a timeout', async () => {
    // A pre-commit hook that sleeps makes `git commit` block for seconds on every OS
    // (git runs hooks through sh, including Git for Windows), so the timer always fires first.
    const slow = path.join(base, 'slow')
    await mkdir(slow)
    setGitRootsResolver(async () => [slow])
    const init = await runGit({ args: ['init', '-b', 'main'], cwd: slow, class: 'local' })
    expect(init.ok).toBe(true)
    // Git checks the committer identity before it runs the hook, and CI sets no global identity.
    await appendFile(path.join(slow, '.git', 'config'), '[user]\n\tname = Test\n\temail = test@example.com\n')
    const hooks = path.join(slow, '.git', 'hooks')
    await mkdir(hooks, { recursive: true })
    await writeFile(path.join(hooks, 'pre-commit'), '#!/bin/sh\nsleep 10\n', { mode: 0o755 })
    const started = Date.now()
    const res = await runGit({ args: ['commit', '--allow-empty', '-m', 'x'], cwd: slow, class: 'local', timeoutMs: 200 })
    expect(res).toEqual({ ok: false, error: { kind: 'timeout', message: expect.stringMatching(/timed out/) } })
    expect(Date.now() - started).toBeLessThan(8_000) // killed, not waited out
  })

  it('returns not_a_repo for a folder that is not a Git_Repository', async () => {
    const res = await runGit({ args: ['status'], cwd: plain, class: 'local' })
    expect(res.ok).toBe(false)
    if (res.ok) return
    expect(res.error.kind).toBe('not_a_repo')
    expect(res.error.message).toMatch(/not a git repository/)
  })

  it('rejects a cwd outside every allowed root before spawning', async () => {
    useGitPath(path.join(base, 'missing-git.exe')) // a spawn would surface as not_installed
    for (const cwd of [base, path.join(repo, '..'), os.tmpdir(), 'relative/dir']) {
      const res = await runGit({ args: ['status'], cwd, class: 'local' })
      expect(res.ok === false && res.error.kind).toBe('bad_cwd')
    }
  })

  it('accepts a cwd from an explicit allowedRoots list (clone parent check)', async () => {
    const res = await runGit({ args: ['rev-parse', '--sq-quote', 'x'], cwd: base, class: 'local' }, { allowedRoots: [base] })
    expect(res.ok).toBe(true)
  })

  it('rejects forbidden arguments before spawning', async () => {
    useGitPath(path.join(base, 'missing-git.exe'))
    for (const args of [['reset', '--hard'], ['push', '--force'], ['-c', 'core.pager=evil', 'status'], []]) {
      const res = await runGit({ args, cwd: repo, class: 'local' })
      expect(res.ok === false && res.error.kind).toBe('not_allowed')
    }
  })

  it('returns not_installed when Git cannot be found', async () => {
    useGitPath(path.join(base, 'missing-git.exe'))
    expect(getGitLocation()).toBeNull()
    const res = await runGit({ args: ['status'], cwd: repo, class: 'local' })
    expect(res.ok === false && res.error.kind).toBe('not_installed')
    expect(res.ok === false && res.error.message).toMatch(/git-scm\.com/)
  })

  it('runs more commands than the concurrency limit and finishes them all', async () => {
    const results = await Promise.all(
      Array.from({ length: 7 }, (_, i) => runGit({ args: ['rev-parse', '--sq-quote', `n${i}`], cwd: repo, class: 'local' })),
    )
    expect(results.map((r) => r.ok && r.stdout.trim())).toEqual(Array.from({ length: 7 }, (_, i) => `'n${i}'`))
  })
})

describe('gitEnv', () => {
  it('adds the non-interactive overlay, and GIT_OPTIONAL_LOCKS only for status', () => {
    const env = gitEnv(['status'], { PATH: '/bin', GIT_DIR: '/elsewhere', LC_ALL: 'de_DE' })
    expect(env).toMatchObject({ PATH: '/bin', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0' })
    expect(env.GIT_DIR).toBeUndefined()
    expect(gitEnv(['commit'], {}).GIT_OPTIONAL_LOCKS).toBeUndefined()
  })

  it('strips IDE askpass variables so auth fails instead of opening a credential dialog', () => {
    const env = gitEnv(['fetch', 'origin'], {
      PATH: '/bin',
      HOME: '/home/me',
      GIT_ASKPASS: '/ide/askpass.sh',
      SSH_ASKPASS: '/ide/ssh-askpass',
      SSH_ASKPASS_REQUIRE: 'force',
      VSCODE_GIT_ASKPASS_MAIN: '/ide/main.js',
      VSCODE_GIT_ASKPASS_NODE: '/ide/node',
      VSCODE_GIT_ASKPASS_EXTRA_ARGS: '',
      VSCODE_GIT_IPC_HANDLE: '/tmp/ipc.sock',
      Git_AskPass: '/mixed-case/on-windows',
      GIT_CONFIG_GLOBAL: '/home/me/.gitconfig',
      GIT_PAGER: 'cat',
    })
    expect(env).toEqual({
      PATH: '/bin',
      HOME: '/home/me',
      GIT_CONFIG_GLOBAL: '/home/me/.gitconfig',
      GIT_PAGER: 'cat',
      GIT_TERMINAL_PROMPT: '0',
      GCM_INTERACTIVE: 'never',
      LC_ALL: 'C',
    })
  })
})

describe('classifyGitFailure', () => {
  it.each([
    ['fatal: could not read Username for \'https://example.com\': terminal prompts disabled', 'auth_failed'],
    ['fatal: not a git repository (or any of the parent directories): .git', 'not_a_repo'],
    ['fatal: Not possible to fast-forward, aborting.', 'non_fast_forward'],
    [' ! [rejected]        main -> main (non-fast-forward)\nerror: failed to push some refs', 'non_fast_forward'],
    ['error: Your local changes to the following files would be overwritten by checkout:', 'dirty_tree'],
  ])('classifies %j as %s', (stderr, kind) => {
    expect(classifyGitFailure(1, stderr).kind).toBe(kind)
  })

  it('detects merge conflicts reported on stdout', () => {
    const stdout = 'CONFLICT (content): Merge conflict in a.txt\nAutomatic merge failed; fix conflicts and then commit the result.'
    expect(classifyGitFailure(1, '', stdout).kind).toBe('conflict')
  })

  it('returns command_failed with the first error line for anything else', () => {
    expect(classifyGitFailure(128, "hint: try this\nfatal: pathspec 'x' did not match any files\n")).toEqual({
      kind: 'command_failed',
      message: "fatal: pathspec 'x' did not match any files",
    })
    expect(classifyGitFailure(2, '')).toEqual({ kind: 'command_failed', message: 'git exited with code 2.' })
  })
})
