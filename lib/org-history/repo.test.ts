/**
 * Integration tests for the History_Repository in temporary folders, with real
 * git. Git's global and system config are isolated (temp HOME,
 * GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM) so the Local_User's identity and
 * hooks are neither read nor needed.
 *
 * Requirements: 9.1, 9.2, 9.4, 9.5, 9.6, 9.8
 */

import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runGit } from '@/lib/git/runner'
import {
  HISTORY_IDENTITY,
  createHistoryRepository,
  historyBranchName,
  isSafeHistoryPath,
  orgHistoryBaseDir,
  parseHistoryLog,
  type HistoryRepository,
} from './repo'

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
let tmp: string
let counter = 0

beforeAll(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'od-org-history-'))
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k]
  const home = path.join(tmp, 'home')
  await mkdir(home)
  const globalConfig = path.join(home, '.gitconfig')
  await writeFile(globalConfig, '')
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.GIT_CONFIG_GLOBAL = globalConfig
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  for (const k of ENV_KEYS.slice(4)) delete process.env[k]
})

afterAll(async () => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
  await rm(tmp, { recursive: true, force: true, maxRetries: 3 })
})

function newRepo(): HistoryRepository {
  return createHistoryRepository({ baseDir: path.join(tmp, `data-${++counter}`, 'org-history') })
}

async function g(repo: HistoryRepository, cwd: string, args: string[]): Promise<string> {
  const res = await runGit({ args, cwd, class: 'local' }, { allowedRoots: [repo.baseDir] })
  if (!res.ok) throw new Error(`git ${args.join(' ')} failed: ${res.error.message}`)
  return res.stdout
}

async function exists(p: string): Promise<boolean> {
  return access(p).then(
    () => true,
    () => false,
  )
}

/** A fake retrieve output folder with the given retrieve-relative files. */
async function retrieveOut(files: Record<string, string>): Promise<string> {
  const dir = path.join(tmp, `out-${++counter}`)
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(dir, ...rel.split('/'))
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, content, 'utf8')
  }
  return dir
}

const CLS = 'main/default/classes/A.cls'
const META = 'main/default/classes/A.cls-meta.xml'

describe('layout helpers', () => {
  it('builds the base folder for each mode and the branch name', () => {
    expect(orgHistoryBaseDir('/data')).toBe(path.join(path.resolve('/data'), 'org-history'))
    expect(orgHistoryBaseDir('/data', 'sample')).toBe(path.join(path.resolve('/data'), 'org-history-sample'))
    expect(historyBranchName('env_1')).toBe('org/env_1')
    expect(() => historyBranchName('../x')).toThrow(/not valid/)
    expect(() => historyBranchName('a/b')).toThrow(/not valid/)
  })

  it('accepts retrieve-relative paths and rejects traversal', () => {
    expect(isSafeHistoryPath(CLS)).toBe(true)
    expect(isSafeHistoryPath('objects/Account/fields/X__c.field-meta.xml')).toBe(true)
    for (const bad of ['', '../x', 'a/../b', './a', '/abs', 'a//b', 'C:/x', 'a\\b', 'a/', 'a\0b']) {
      expect(isSafeHistoryPath(bad), bad).toBe(false)
    }
  })
})

describe('parseHistoryLog', () => {
  it('parses subject, date, and body per record and skips malformed ones', () => {
    const a = 'a'.repeat(40)
    const b = 'b'.repeat(40)
    const out =
      `\x1e${a}\t2024-05-01T10:00:00+00:00\tSync DEV: 1 changed, 0 deleted\nApexClass:A\n2024-05-01 Ann Apex Class: Changed A\n\n` +
      `\x1e${b}\t2024-04-30T09:00:00+02:00\tFirst\tsync\n\n` +
      `\x1enot-a-sha\tdate\tx\n`
    expect(parseHistoryLog(out)).toEqual([
      {
        sha: a,
        committedAt: '2024-05-01T10:00:00+00:00',
        subject: 'Sync DEV: 1 changed, 0 deleted',
        body: 'ApexClass:A\n2024-05-01 Ann Apex Class: Changed A',
      },
      { sha: b, committedAt: '2024-04-30T09:00:00+02:00', subject: 'First\tsync', body: '' },
    ])
  })
})

describe('History_Repository', () => {
  it('creates the repository with an empty root commit, a local identity, and no Remote (R9.1, R9.6)', async () => {
    const repo = newRepo()
    await repo.ensureRepo()
    await repo.ensureRepo() // idempotent

    expect((await g(repo, repo.repoDir, ['rev-list', '--count', 'HEAD'])).trim()).toBe('1')
    expect((await g(repo, repo.repoDir, ['show', '--format=', '--name-only', 'HEAD'])).trim()).toBe('')
    expect((await g(repo, repo.repoDir, ['config', '--local', 'user.name'])).trim()).toBe(HISTORY_IDENTITY.name)
    expect((await g(repo, repo.repoDir, ['config', '--local', 'user.email'])).trim()).toBe(HISTORY_IDENTITY.email)
    expect(await repo.remotes()).toEqual([])
  })

  it('creates one branch and worktree per Environment from the root commit (R9.2)', async () => {
    const repo = newRepo()
    const dev = await repo.ensureBranch('dev')
    const uat = await repo.ensureBranch('uat')
    expect(dev).toEqual({ envId: 'dev', branch: 'org/dev', dir: path.join(repo.baseDir, 'worktrees', 'dev') })
    expect(await repo.ensureBranch('dev')).toEqual(dev) // idempotent

    const root = (await g(repo, repo.repoDir, ['rev-parse', 'HEAD'])).trim()
    expect((await g(repo, repo.repoDir, ['rev-parse', 'refs/heads/org/dev'])).trim()).toBe(root)
    expect((await g(repo, uat.dir, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim()).toBe('org/uat')
    expect(await repo.hasBranch('dev')).toBe(true)
    expect(await repo.hasBranch('prod')).toBe(false)
  })

  it('copies files under force-app, commits once, and skips a commit when nothing changed (R9.4, R9.5)', async () => {
    const repo = newRepo()
    const wt = await repo.ensureBranch('dev')
    const out = await retrieveOut({ [CLS]: 'public class A {}\r\n', [META]: '<xml/>\n' })

    await repo.copyFiles('dev', out, [CLS, META])
    expect(await readFile(path.join(wt.dir, 'force-app', ...CLS.split('/')), 'utf8')).toBe('public class A {}\r\n')

    const message = 'Sync DEV: 1 changed, 0 deleted\n\nApexClass:A\n2024-05-01T10:00:00Z Ann Apex Class: Changed class A'
    const sha = await repo.commit('dev', message)
    expect(sha).toMatch(/^[0-9a-f]{40}$/)

    // Same files again: no commit.
    await repo.copyFiles('dev', out, [CLS, META])
    expect(await repo.commit('dev', 'Sync DEV: 0 changed, 0 deleted')).toBeNull()

    const log = await repo.log('dev')
    expect(log).toHaveLength(1)
    expect(log[0]).toMatchObject({ sha, subject: 'Sync DEV: 1 changed, 0 deleted' })
    expect(log[0].body).toContain('Ann Apex Class: Changed class A')
    expect(Number.isNaN(Date.parse(log[0].committedAt))).toBe(false)

    expect(await repo.show('dev', sha!, CLS)).toBe('public class A {}\r\n')
    expect(await repo.readWorking('dev', META)).toBe('<xml/>\n')
    expect(await repo.remotes()).toEqual([])
  })

  it('records deletions, filters the log by path, and shows older versions', async () => {
    const repo = newRepo()
    await repo.ensureBranch('dev')
    const first = await repo.commit('dev', 'first').catch(() => null)
    expect(first).toBeNull() // empty worktree: nothing to commit

    await repo.writeFiles('dev', new Map([[CLS, 'v1'], ['main/default/flows/F.flow-meta.xml', 'flow']]))
    const c1 = (await repo.commit('dev', 'Sync: 2 changed'))!
    await repo.writeFiles('dev', new Map([[CLS, 'v2']]))
    const c2 = (await repo.commit('dev', 'Sync: 1 changed'))!
    await repo.removeFiles('dev', [CLS, 'main/default/classes/Missing.cls'])
    const c3 = (await repo.commit('dev', 'Sync: 0 changed, 1 deleted'))!

    expect((await repo.log('dev', { paths: [CLS] })).map((c) => c.sha)).toEqual([c3, c2, c1])
    expect((await repo.log('dev', { paths: ['main/default/flows/F.flow-meta.xml'] })).map((c) => c.sha)).toEqual([c1])
    expect((await repo.log('dev', { maxCount: 1 })).map((c) => c.sha)).toEqual([c3])

    expect(await repo.show('dev', c1, CLS)).toBe('v1')
    expect(await repo.show('dev', c2, CLS)).toBe('v2')
    expect(await repo.show('dev', c3, CLS)).toBeNull()
    expect(await repo.readWorking('dev', CLS)).toBeNull()
    // The emptied classes folder was removed.
    expect(await exists(path.join(repo.baseDir, 'worktrees', 'dev', 'force-app', 'main', 'default', 'classes'))).toBe(false)
  })

  it('keeps Environments apart, including when they commit in parallel', async () => {
    const repo = newRepo()
    await Promise.all([repo.ensureBranch('dev'), repo.ensureBranch('uat')])
    await Promise.all([
      repo.writeFiles('dev', new Map([[CLS, 'dev body']])),
      repo.writeFiles('uat', new Map([[CLS, 'uat body']])),
    ])
    const [devSha, uatSha] = await Promise.all([repo.commit('dev', 'dev sync'), repo.commit('uat', 'uat sync')])

    expect(await repo.show('dev', devSha!, CLS)).toBe('dev body')
    expect(await repo.show('uat', uatSha!, CLS)).toBe('uat body')
    // A commit from another Environment's branch is not readable through this one.
    expect(await repo.show('dev', uatSha!, CLS)).toBeNull()
    expect((await repo.log('dev')).map((c) => c.subject)).toEqual(['dev sync'])
  })

  it('rejects unsafe ids, paths, and commits', async () => {
    const repo = newRepo()
    await repo.ensureBranch('dev')
    const out = await retrieveOut({ 'a.txt': 'x' })
    await expect(repo.ensureBranch('../evil')).rejects.toMatchObject({ kind: 'invalid_env' })
    await expect(repo.copyFiles('dev', out, ['../a.txt'])).rejects.toMatchObject({ kind: 'invalid_path' })
    await expect(repo.writeFiles('dev', new Map([['a/../../x', 'x']]))).rejects.toMatchObject({ kind: 'invalid_path' })
    await expect(repo.removeFiles('dev', ['/etc/passwd'])).rejects.toMatchObject({ kind: 'invalid_path' })
    await expect(repo.show('dev', 'HEAD', CLS)).rejects.toMatchObject({ kind: 'invalid_commit' })
    await expect(repo.log('dev', { paths: ['..'] })).rejects.toMatchObject({ kind: 'invalid_path' })
    expect(await exists(path.join(repo.baseDir, 'worktrees', 'x'))).toBe(false)
  })

  it('deletes the branch and worktree, even with uncommitted files, and allows a fresh start (R9.8)', async () => {
    const repo = newRepo()
    const wt = await repo.ensureBranch('dev')
    await repo.ensureBranch('uat')
    await repo.writeFiles('dev', new Map([[CLS, 'body']]))
    expect(await repo.commit('dev', 'sync')).not.toBeNull()
    await repo.writeFiles('dev', new Map([['main/default/classes/Dirty.cls', 'untracked']]))

    await repo.removeBranch('dev')
    expect(await repo.hasBranch('dev')).toBe(false)
    expect(await exists(wt.dir)).toBe(false)
    expect(await repo.log('dev')).toEqual([])
    expect(await repo.hasBranch('uat')).toBe(true)
    const listed = await g(repo, repo.repoDir, ['worktree', 'list', '--porcelain'])
    expect(listed).not.toContain('org/dev')

    await repo.removeBranch('dev') // already gone: no error

    const again = await repo.ensureBranch('dev')
    expect(await repo.readWorking('dev', CLS)).toBeNull()
    expect((await g(repo, again.dir, ['rev-list', '--count', 'HEAD'])).trim()).toBe('1')
    expect(await repo.remotes()).toEqual([])
  })

  it('deletes a branch whose worktree folder was lost', async () => {
    const repo = newRepo()
    const wt = await repo.ensureBranch('dev')
    await repo.writeFiles('dev', new Map([[CLS, 'body']]))
    await repo.commit('dev', 'sync')
    await rm(wt.dir, { recursive: true, force: true })

    await repo.removeBranch('dev')
    expect(await repo.hasBranch('dev')).toBe(false)
    expect(await exists(wt.dir)).toBe(false)
  })
})
