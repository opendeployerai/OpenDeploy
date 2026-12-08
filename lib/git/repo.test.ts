/**
 * Integration tests for lib/git/repo.ts in temporary repositories, with a
 * temporary bare repository as the Remote. Git's global and system config are
 * isolated (temp HOME, GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM) so the Local_User's
 * own config, identity, and credential helpers are neither read nor touched;
 * every commit identity is set with `git config --local`.
 */

import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runGit, setGitRootsResolver } from './runner'
import {
  CREDENTIALS_NOTE,
  DIRTY_TREE_NOTE,
  DIVERGED_NOTE,
  commit,
  createBranch,
  diffFile,
  diffRefs,
  fetch,
  listBranches,
  listRemotes,
  parseFetchOutput,
  pull,
  push,
  readStatus,
  stage,
  switchBranch,
  unstage,
  type RepoResult,
} from './repo'

/**
 * Isolated for the suite. The askpass variables are cleared because an IDE
 * terminal (VS Code, Kiro) points GIT_ASKPASS at its own credential dialog,
 * which would answer git's auth prompt instead of letting it fail.
 */
const ENV_KEYS = [
  'HOME',
  'USERPROFILE',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_NOSYSTEM',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
  'VSCODE_GIT_ASKPASS_MAIN',
  'VSCODE_GIT_ASKPASS_NODE',
  'VSCODE_GIT_ASKPASS_EXTRA_ARGS',
  'VSCODE_GIT_IPC_HANDLE',
] as const
const savedEnv: Record<string, string | undefined> = {}
let base: string
let counter = 0

/** Runs a setup git command anywhere under `base` and fails the test when it fails. */
async function g(cwd: string, args: string[]): Promise<string> {
  const res = await runGit({ args, cwd, class: args[0] === 'clone' ? 'network' : 'local' }, { allowedRoots: [base] })
  if (!res.ok) throw new Error(`git ${args.join(' ')} failed: ${res.error.message}`)
  return res.stdout
}

async function identity(repo: string): Promise<void> {
  await g(repo, ['config', '--local', 'user.name', 'Test User'])
  await g(repo, ['config', '--local', 'user.email', 'test@example.com'])
}

async function newRepo(): Promise<string> {
  const repo = path.join(base, `repo-${++counter}`)
  await mkdir(repo)
  await g(repo, ['init', '-b', 'main'])
  await identity(repo)
  return repo
}

async function newBareRemote(): Promise<string> {
  const remote = path.join(base, `remote-${++counter}.git`)
  await mkdir(remote)
  await g(remote, ['init', '--bare', '-b', 'main'])
  return remote
}

async function write(repo: string, rel: string, text: string): Promise<void> {
  await writeFile(path.join(repo, rel), text)
}

async function commitFile(repo: string, rel: string, text: string, message: string): Promise<string> {
  await write(repo, rel, text)
  expect(value(await stage(repo, [rel]))).toBeUndefined()
  return value(await commit(repo, message)).sha
}

function value<T>(res: RepoResult<T>): T {
  if (!res.ok) throw new Error(`expected ok, got ${res.error.kind}: ${res.error.message}`)
  return res.value
}

function errorOf<T>(res: RepoResult<T>) {
  if (res.ok) throw new Error('expected an error result')
  return res.error
}

/** A repo with one commit on main, pushed to a fresh bare Remote with upstream set. */
async function repoWithRemote(): Promise<{ repo: string; remote: string }> {
  const repo = await newRepo()
  const remote = await newBareRemote()
  await commitFile(repo, 'a.txt', 'one\n', 'first')
  await g(repo, ['remote', 'add', 'origin', remote])
  value(await push(repo, { setUpstream: { remote: 'origin' } }))
  return { repo, remote }
}

async function cloneOf(remote: string): Promise<string> {
  const dest = path.join(base, `clone-${++counter}`)
  await g(base, ['clone', remote, dest])
  await identity(dest)
  return dest
}

beforeAll(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'opendeploy-git-repo-')))
  const home = path.join(base, 'home')
  await mkdir(home)
  await writeFile(path.join(home, '.gitconfig'), '')
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key]
    delete process.env[key]
  }
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.GIT_CONFIG_GLOBAL = path.join(home, '.gitconfig')
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  setGitRootsResolver(async () => [base])
})

afterAll(async () => {
  setGitRootsResolver(null)
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

describe('unborn repository (R9.5)', () => {
  it('reports no commits, still shows the Working_Tree_Status, and stages, unstages, and commits', async () => {
    const repo = await newRepo()
    await write(repo, 'a.txt', 'hello\n')

    const status = value(await readStatus(repo))
    expect(status.hasCommits).toBe(false)
    expect(status.currentBranch).toBe('main')
    expect(status.untracked.map((f) => f.path)).toEqual(['a.txt'])

    expect(value(await listBranches(repo))).toEqual([{ name: 'main', current: true, upstream: null }])
    expect(errorOf(await commit(repo, 'x')).kind).toBe('nothing_staged')

    value(await stage(repo, ['a.txt']))
    expect(value(await readStatus(repo)).staged.map((f) => [f.path, f.index])).toEqual([['a.txt', 'A']])

    value(await unstage(repo, ['a.txt']))
    const unstaged = value(await readStatus(repo))
    expect(unstaged.staged).toEqual([])
    expect(unstaged.untracked.map((f) => f.path)).toEqual(['a.txt'])

    value(await stage(repo, ['a.txt']))
    expect(errorOf(await commit(repo, '   ')).kind).toBe('empty_message')
    const result = value(await commit(repo, 'first commit'))
    expect(result.sha).toMatch(/^[0-9a-f]{40,64}$/)
    expect(result.branch).toBe('main')
    expect(value(await readStatus(repo)).hasCommits).toBe(true)
  })
})

describe('stage, unstage, diff (R9.3, R10.1)', () => {
  it('stages exactly the named files and rejects paths outside the Project_Root', async () => {
    const repo = await newRepo()
    await write(repo, 'a.txt', 'a\n')
    await write(repo, 'b.txt', 'b\n')
    await write(repo, 'reset', 'named like a forbidden subcommand\n')

    value(await stage(repo, ['a.txt', 'reset']))
    const status = value(await readStatus(repo))
    expect(status.staged.map((f) => f.path)).toEqual(['a.txt', 'reset'])
    expect(status.untracked.map((f) => f.path)).toEqual(['b.txt'])

    expect(errorOf(await stage(repo, ['../outside.txt'])).kind).toBe('invalid_path')
    expect(errorOf(await stage(repo, [path.join(base, 'elsewhere.txt')])).kind).toBe('invalid_path')
    expect(errorOf(await unstage(repo, ['..'])).kind).toBe('invalid_path')
    expect(errorOf(await stage(repo, [])).kind).toBe('invalid_path')
  })

  it('shows unstaged and staged line diffs for one file, and diffs between refs', async () => {
    const repo = await newRepo()
    await commitFile(repo, 'a.txt', 'one\n', 'first')
    await write(repo, 'a.txt', 'one\ntwo\n')

    expect(value(await diffFile(repo, 'a.txt', { staged: false }))).toContain('+two')
    expect(value(await diffFile(repo, 'a.txt', { staged: true }))).toBe('')
    value(await stage(repo, ['a.txt']))
    expect(value(await diffFile(repo, 'a.txt', { staged: true }))).toContain('+two')

    value(await unstage(repo, ['a.txt']))
    expect(value(await readStatus(repo)).changed.map((f) => [f.path, f.worktree])).toEqual([['a.txt', 'M']])

    value(await createBranch(repo, 'feature/x'))
    value(await stage(repo, ['a.txt']))
    value(await commit(repo, 'second'))
    const diff = value(await diffRefs(repo, 'main', 'feature/x'))
    expect(diff).toContain('+two')
    expect(value(await diffRefs(repo, 'main', 'feature/x', ['b.txt']))).toBe('')
    expect(errorOf(await diffRefs(repo, '--output=x', 'main')).kind).toBe('invalid_ref')
  })
})

describe('branches (R9.1, R10.5–R10.7)', () => {
  it('creates and switches branches and lists them with the current one', async () => {
    const repo = await newRepo()
    await commitFile(repo, 'a.txt', 'one\n', 'first')

    value(await createBranch(repo, 'feature/x'))
    expect(value(await readStatus(repo)).currentBranch).toBe('feature/x')
    expect(value(await switchBranch(repo, 'main'))).toEqual({ branch: 'main' })
    expect(value(await listBranches(repo))).toEqual([
      { name: 'feature/x', current: false, upstream: null },
      { name: 'main', current: true, upstream: null },
    ])

    expect(errorOf(await createBranch(repo, '-x')).kind).toBe('invalid_branch')
    expect(errorOf(await switchBranch(repo, 'bad..name')).kind).toBe('invalid_branch')
  })

  it('returns dirty_tree and keeps uncommitted changes when a switch would overwrite them', async () => {
    const repo = await newRepo()
    await commitFile(repo, 'a.txt', 'main\n', 'first')
    value(await createBranch(repo, 'other'))
    await commitFile(repo, 'a.txt', 'other\n', 'change on other')
    await write(repo, 'a.txt', 'uncommitted\n')

    const error = errorOf(await switchBranch(repo, 'main'))
    expect(error.kind).toBe('dirty_tree')
    expect(error.message).toContain(DIRTY_TREE_NOTE)
    expect(await readFile(path.join(repo, 'a.txt'), 'utf8')).toBe('uncommitted\n')
    expect(value(await readStatus(repo)).currentBranch).toBe('other')
  })
})

describe('no Remote (R11.6)', () => {
  it('lists no remotes and refuses fetch, pull, and push', async () => {
    const repo = await newRepo()
    await commitFile(repo, 'a.txt', 'one\n', 'first')
    expect(value(await listRemotes(repo))).toEqual([])
    expect(errorOf(await fetch(repo, 'origin')).kind).toBe('no_remote')
    expect(errorOf(await pull(repo)).kind).toBe('no_remote')
    expect(errorOf(await push(repo, {})).kind).toBe('no_remote')
    expect(errorOf(await push(repo, { setUpstream: { remote: 'origin' } })).kind).toBe('no_remote')
  })
})

describe('sync with a bare Remote (R11.1–R11.3, R11.7)', () => {
  it('pushes with --set-upstream only when asked, then to the upstream', async () => {
    const { repo, remote } = await repoWithRemote()
    expect(value(await listRemotes(repo))).toEqual([{ name: 'origin', fetchUrl: remote, pushUrl: remote }])
    expect(value(await readStatus(repo)).upstream).toBe('origin/main')

    value(await createBranch(repo, 'topic'))
    await commitFile(repo, 'b.txt', 'b\n', 'topic work')
    expect(errorOf(await push(repo, {})).kind).toBe('no_upstream')
    expect(value(await readStatus(repo)).upstream).toBeNull()
    expect(errorOf(await push(repo, { setUpstream: { remote: '-bad' } })).kind).toBe('invalid_remote')
    expect(value(await push(repo, { setUpstream: { remote: 'origin' } }))).toEqual({
      branch: 'topic',
      upstream: 'origin/topic',
      setUpstream: true,
    })

    await commitFile(repo, 'b.txt', 'b2\n', 'more topic work')
    expect(value(await push(repo, {}))).toEqual({ branch: 'topic', upstream: 'origin/topic', setUpstream: false })
    expect(value(await readStatus(repo)).ahead).toBe(0)
    expect(value(await listBranches(repo))).toEqual([
      { name: 'main', current: false, upstream: 'origin/main' },
      { name: 'topic', current: true, upstream: 'origin/topic' },
    ])
  }, 60_000)

  it('fetches and reports updated refs, then pulls fast-forward only', async () => {
    const { repo, remote } = await repoWithRemote()
    const other = await cloneOf(remote)
    const pushed = await commitFile(other, 'a.txt', 'one\ntwo\n', 'from other')
    value(await push(other, {}))

    const fetched = value(await fetch(repo, 'origin'))
    expect(fetched.remote).toBe('origin')
    expect(fetched.updatedRefs).toEqual([expect.objectContaining({ from: 'main', to: 'origin/main' })])
    expect(value(await readStatus(repo)).behind).toBe(1)

    const before = value(await readStatus(repo))
    expect(before.hasCommits).toBe(true)
    const pulled = value(await pull(repo))
    expect(pulled).toEqual({ before: expect.any(String), after: pushed, updated: true })
    expect(await readFile(path.join(repo, 'a.txt'), 'utf8')).toBe('one\ntwo\n')
    expect(value(await pull(repo)).updated).toBe(false)
  }, 60_000)

  it('reports non_fast_forward on a divergent pull and does not merge or rebase', async () => {
    const { repo, remote } = await repoWithRemote()
    const other = await cloneOf(remote)
    await commitFile(other, 'b.txt', 'other\n', 'other side')
    value(await push(other, {}))
    const local = await commitFile(repo, 'c.txt', 'local\n', 'local side')

    const error = errorOf(await pull(repo))
    expect(error.kind).toBe('non_fast_forward')
    expect(error.message).toContain(DIVERGED_NOTE)
    const status = value(await readStatus(repo))
    expect(await g(repo, ['rev-parse', 'HEAD'])).toBe(`${local}\n`)
    expect(status.staged).toEqual([])
    expect(status.changed).toEqual([])

    expect(errorOf(await push(repo, {})).kind).toBe('non_fast_forward')
  }, 60_000)

  it('requires an upstream to pull', async () => {
    const { repo } = await repoWithRemote()
    value(await createBranch(repo, 'local-only'))
    expect(errorOf(await pull(repo)).kind).toBe('no_upstream')
  }, 60_000)
})

describe('authentication failure (R11.4)', () => {
  let server: Server
  let url: string

  beforeAll(async () => {
    server = createServer((_req, res) => {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="test"', 'Content-Type': 'text/plain' })
      res.end('Unauthorized')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/org/repo.git`
  })

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  it('returns auth_failed with the credentials note instead of prompting', async () => {
    const repo = await newRepo()
    await commitFile(repo, 'a.txt', 'one\n', 'first')
    await g(repo, ['remote', 'add', 'origin', url])

    const fetched = errorOf(await fetch(repo, 'origin'))
    expect(fetched.kind).toBe('auth_failed')
    expect(fetched.message).toContain(CREDENTIALS_NOTE)

    const pushed = errorOf(await push(repo, { setUpstream: { remote: 'origin' } }))
    expect(pushed.kind).toBe('auth_failed')
  }, 30_000)
})

describe('parseFetchOutput', () => {
  it('reads new, fast-forward, and forced ref updates', () => {
    const stderr = [
      'From /tmp/remote.git',
      ' * [new branch]      topic      -> origin/topic',
      '   1a2b3c4..5d6e7f8  main       -> origin/main',
      ' + aaaaaaa...bbbbbbb rewrite    -> origin/rewrite  (forced update)',
    ].join('\n')
    expect(parseFetchOutput(stderr)).toEqual([
      { flag: '*', summary: '[new branch]', from: 'topic', to: 'origin/topic' },
      { flag: ' ', summary: '1a2b3c4..5d6e7f8', from: 'main', to: 'origin/main' },
      { flag: '+', summary: 'aaaaaaa...bbbbbbb', from: 'rewrite', to: 'origin/rewrite' },
    ])
  })
})
