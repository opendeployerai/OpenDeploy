/**
 * Integration tests for lib/git/vc-mode.ts in temporary folders. Git's global
 * and system config are isolated: HOME points at a temp folder whose
 * `.gitconfig` (GIT_CONFIG_GLOBAL) holds a known text that the tests check is
 * never changed, and GIT_CONFIG_NOSYSTEM keeps the machine's system config
 * (and any credential helper it names) out. IDE askpass variables are left in
 * place on purpose: the runner strips them, so the auth test proves a clone
 * fails cleanly instead of opening a credential dialog.
 */

import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createInProcessProjectLock, type ProjectLock } from '@/lib/projects/lock'
import { createProjectRegistry } from '@/lib/projects/registry'
import type { LocalProject } from '@/lib/projects/types'
import { MemoryStorage } from '@/lib/storage/memory'
import { REDACTED } from '@/lib/salesforce/redact'
import { runGit, setGitRootsResolver } from './runner'
import {
  createVersionControlService,
  identityConfigCommands,
  INITIAL_COMMIT_MESSAGE,
  validateIdentity,
  type VersionControlDeps,
} from './vc-mode'

const ENV_KEYS = ['HOME', 'USERPROFILE', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'] as const
const GLOBAL_CONFIG_TEXT = '# global config owned by the Local_User; must stay unchanged\n[core]\n\tautocrlf = false\n'
const savedEnv: Record<string, string | undefined> = {}

let base: string
let globalConfig: string
let counter = 0
let storage: MemoryStorage
let lock: ProjectLock

const IDENTITY = { name: 'Test User', email: 'test@example.com' }

function service(extra: Partial<VersionControlDeps> = {}) {
  return createVersionControlService({
    storage: () => storage,
    mode: () => 'cli',
    dataDir: () => path.join(base, 'data'),
    lock: () => lock,
    ...extra,
  })
}

/** Runs a setup git command anywhere under `base` and fails the test when it fails. */
async function g(cwd: string, args: string[]): Promise<string> {
  const res = await runGit({ args, cwd, class: 'local' }, { allowedRoots: [base] })
  if (!res.ok) throw new Error(`git ${args.join(' ')} failed: ${res.error.message}`)
  return res.stdout
}

async function exists(p: string): Promise<boolean> {
  return access(p).then(
    () => true,
    () => false,
  )
}

async function writeProjectFiles(dir: string): Promise<void> {
  await mkdir(path.join(dir, 'force-app', 'main', 'default', 'classes'), { recursive: true })
  await writeFile(
    path.join(dir, 'sfdx-project.json'),
    JSON.stringify({ packageDirectories: [{ path: 'force-app', default: true }] }),
  )
  await writeFile(path.join(dir, 'force-app', 'main', 'default', 'classes', 'A.cls'), 'public class A {}\n')
}

/** A registered Local_Project in a fresh folder. */
async function newProject(): Promise<LocalProject> {
  const dir = path.join(base, `project-${++counter}`)
  await writeProjectFiles(dir)
  const registered = await createProjectRegistry({
    storage: () => storage,
    mode: () => 'cli',
    dataDir: () => path.join(base, 'data'),
  }).register({ root: dir, label: `Project ${counter}` })
  if (!registered.ok) throw new Error(registered.message)
  return registered.project
}

async function flag(id: string): Promise<boolean | undefined> {
  return (await storage.projects.get(id))?.versionControl
}

async function expectGlobalUntouched(): Promise<void> {
  expect(await readFile(globalConfig, 'utf8')).toBe(GLOBAL_CONFIG_TEXT)
}

/** A bare Remote whose `main` holds a Salesforce DX project. */
async function seededRemote(): Promise<string> {
  const seed = path.join(base, `seed-${++counter}`)
  await writeProjectFiles(seed)
  await g(seed, ['init', '-b', 'main'])
  await g(seed, ['config', '--local', 'user.name', 'Seed'])
  await g(seed, ['config', '--local', 'user.email', 'seed@example.com'])
  await g(seed, ['add', '--all'])
  await g(seed, ['commit', '--message=seed'])
  const remote = path.join(base, `remote-${counter}.git`)
  await mkdir(remote)
  await g(remote, ['init', '--bare', '-b', 'main'])
  await g(seed, ['push', remote, 'main'])
  return remote
}

beforeAll(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'opendeploy-vc-mode-')))
  const home = path.join(base, 'home')
  await mkdir(home)
  globalConfig = path.join(home, '.gitconfig')
  await writeFile(globalConfig, GLOBAL_CONFIG_TEXT)
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key]
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.GIT_CONFIG_GLOBAL = globalConfig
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

beforeEach(() => {
  storage = new MemoryStorage()
  lock = createInProcessProjectLock()
})

describe('validateIdentity and identityConfigCommands (R24.3–R24.5)', () => {
  it('names the broken rule and trims accepted values', () => {
    expect(validateIdentity('  Ada  ', ' ada@example.com ')).toEqual({ ok: true, name: 'Ada', email: 'ada@example.com' })
    expect(validateIdentity('   ', 'a@b')).toMatchObject({ ok: false, reason: 'empty_name' })
    expect(validateIdentity('Ada', 'ada.example.com')).toMatchObject({ ok: false, reason: 'bad_email' })
    expect(validateIdentity('Ada', 'a@b@c')).toMatchObject({ ok: false, reason: 'bad_email' })
  })

  it('builds local-only config commands', () => {
    for (const args of identityConfigCommands('Ada', 'ada@example.com')) {
      const options = args.slice(0, args.indexOf('--'))
      expect(options).toEqual(['config', '--local'])
    }
  })
})

describe('enable: init (R7.2, R24.1, R24.2)', () => {
  it('asks for a missing identity before touching the folder', async () => {
    const project = await newProject()
    const res = await service().enable({ kind: 'init', projectId: project.id })
    expect(res).toMatchObject({ ok: false, reason: 'identity_required', missing: ['name', 'email'] })
    expect(await exists(path.join(project.root, '.git'))).toBe(false)
    expect(await flag(project.id)).toBe(false)

    const bad = await service().enable({ kind: 'init', projectId: project.id, identity: { name: 'A', email: 'nope' } })
    expect(bad).toMatchObject({ ok: false, reason: 'bad_email' })
    expect(await exists(path.join(project.root, '.git'))).toBe(false)
  })

  it('initializes main with an initial commit, writes the identity locally, and leaves other projects alone', async () => {
    const project = await newProject()
    const other = await newProject()

    const res = await service().enable({ kind: 'init', projectId: project.id, identity: IDENTITY })
    expect(res).toEqual({ ok: true, projectId: project.id, mainBranch: 'main' })

    expect((await g(project.root, ['branch', '--show-current'])).trim()).toBe('main')
    expect((await g(project.root, ['log', '--format=%s'])).trim()).toBe(INITIAL_COMMIT_MESSAGE)
    expect((await g(project.root, ['log', '--format=%an <%ae>'])).trim()).toBe('Test User <test@example.com>')
    expect((await g(project.root, ['log', '--format=', '--name-only'])).split('\n')).toEqual(
      expect.arrayContaining(['sfdx-project.json', 'force-app/main/default/classes/A.cls']),
    )
    expect((await g(project.root, ['config', '--local', '--get', 'user.email'])).trim()).toBe('test@example.com')
    await expectGlobalUntouched()

    expect(await flag(project.id)).toBe(true)
    expect(await storage.projectGit.get(project.id)).toMatchObject({
      mainBranch: 'main',
      remoteName: null,
      remoteUrl: null,
      identitySet: true,
    })

    // R7.7: the other project is untouched.
    expect(await flag(other.id)).toBe(false)
    expect(await storage.projectGit.get(other.id)).toBeNull()
    expect(await exists(path.join(other.root, '.git'))).toBe(false)

    expect(await service().enable({ kind: 'init', projectId: project.id })).toMatchObject({
      ok: false,
      reason: 'already_repo',
    })
  }, 30_000)

  it('uses an effective global identity, reading it without writing it (R24.1, R24.4)', async () => {
    const project = await newProject()
    const otherGlobal = path.join(base, 'home', 'with-identity.gitconfig')
    const text = '[user]\n\tname = Global Person\n\temail = global@example.com\n'
    await writeFile(otherGlobal, text)
    process.env.GIT_CONFIG_GLOBAL = otherGlobal
    try {
      expect(await service().readIdentity(project.id)).toEqual({
        ok: true,
        name: 'Global Person',
        email: 'global@example.com',
      })
      const res = await service().enable({ kind: 'init', projectId: project.id })
      expect(res).toMatchObject({ ok: true, mainBranch: 'main' })
      expect((await g(project.root, ['log', '--format=%an'])).trim()).toBe('Global Person')
      expect(await storage.projectGit.get(project.id)).toMatchObject({ identitySet: false })
      expect(await readFile(otherGlobal, 'utf8')).toBe(text)
    } finally {
      process.env.GIT_CONFIG_GLOBAL = globalConfig
    }
  }, 30_000)
})

describe('disable and adopt (R7.3, R7.5, R7.6, R12.4)', () => {
  it('turns off the flag only, and a later adopt finds the repository and data intact', async () => {
    const project = await newProject()
    const other = await newProject()
    const vc = service()
    expect(await vc.enable({ kind: 'init', projectId: project.id, identity: IDENTITY })).toMatchObject({ ok: true })
    const head = (await g(project.root, ['rev-parse', 'HEAD'])).trim()
    const snapshot = {
      projectId: project.id,
      sourceEnvId: null,
      sourceLabel: 'Dev',
      componentIds: ['ApexClass:A'],
      files: [],
      finishedAt: new Date().toISOString(),
    }
    await storage.retrieveSnapshots.save(snapshot)
    const gitBefore = await storage.projectGit.get(project.id)

    expect(await vc.disable(project.id)).toEqual({ ok: true })
    expect(await flag(project.id)).toBe(false)
    expect(await exists(path.join(project.root, '.git'))).toBe(true)
    expect(await exists(path.join(project.root, 'force-app', 'main', 'default', 'classes', 'A.cls'))).toBe(true)
    expect(await storage.projectGit.get(project.id)).toEqual(gitBefore)
    expect(await storage.retrieveSnapshots.get(project.id)).toEqual(snapshot)
    expect(await flag(other.id)).toBe(false)

    expect(await vc.enable({ kind: 'adopt', projectId: project.id })).toEqual({
      ok: true,
      projectId: project.id,
      mainBranch: 'main',
    })
    expect(await flag(project.id)).toBe(true)
    expect((await g(project.root, ['rev-parse', 'HEAD'])).trim()).toBe(head)
    expect((await g(project.root, ['rev-list', '--count', 'HEAD'])).trim()).toBe('1')
    expect(await storage.retrieveSnapshots.get(project.id)).toEqual(snapshot)
    await expectGlobalUntouched()
  }, 30_000)

  it('adopts an existing repository without reinitializing and reads its Main_Branch', async () => {
    const project = await newProject()
    await g(project.root, ['init', '-b', 'trunk'])
    await g(project.root, ['config', '--local', 'user.name', 'Existing'])
    await g(project.root, ['config', '--local', 'user.email', 'existing@example.com'])
    await g(project.root, ['remote', 'add', 'upstream', 'https://user:s3cret@example.com/org/repo.git'])
    await g(project.root, ['add', '--all'])
    await g(project.root, ['commit', '--message=existing history'])

    const res = await service().enable({ kind: 'adopt', projectId: project.id })
    expect(res).toEqual({ ok: true, projectId: project.id, mainBranch: 'trunk' })
    expect((await g(project.root, ['log', '--format=%s'])).trim()).toBe('existing history')
    expect(await storage.projectGit.get(project.id)).toMatchObject({
      mainBranch: 'trunk',
      remoteName: 'upstream',
      remoteUrl: `https://${REDACTED}@example.com/org/repo.git`,
      identitySet: true,
    })
  }, 30_000)

  it('refuses to adopt a folder that is not a Git_Repository', async () => {
    const project = await newProject()
    expect(await service().enable({ kind: 'adopt', projectId: project.id })).toMatchObject({
      ok: false,
      reason: 'not_a_repo',
    })
    expect(await flag(project.id)).toBe(false)
  })

  it('reports project_busy while another Git action holds the Project_Lock', async () => {
    const project = await newProject()
    const held = await lock.acquire(project.id, 'git.commit')
    expect(held.ok).toBe(true)
    expect(await service().enable({ kind: 'adopt', projectId: project.id })).toMatchObject({
      ok: false,
      reason: 'project_busy',
      heldBy: { operation: 'git.commit' },
    })
    expect(await service().disable(project.id)).toMatchObject({ ok: false, reason: 'project_busy' })
    if (held.ok) await held.release()
  })

  it('rejects an unknown project', async () => {
    expect(await service().enable({ kind: 'adopt', projectId: 'missing' })).toMatchObject({ reason: 'project_unknown' })
    expect(await service().disable('missing')).toMatchObject({ reason: 'project_unknown' })
  })
})

describe('setIdentity and readIdentity (R24.1, R24.3–R24.5)', () => {
  it('validates, then writes only the local config', async () => {
    const project = await newProject()
    const vc = service()
    await g(project.root, ['init', '-b', 'main'])
    expect(await vc.enable({ kind: 'adopt', projectId: project.id })).toMatchObject({ ok: true })
    expect(await storage.projectGit.get(project.id)).toMatchObject({ identitySet: false })
    expect(await vc.readIdentity(project.id)).toEqual({ ok: true, name: null, email: null })

    expect(await vc.setIdentity(project.id, '  ', 'a@b')).toMatchObject({ ok: false, reason: 'empty_name' })
    expect(await vc.setIdentity(project.id, 'Ada', 'a@@b')).toMatchObject({ ok: false, reason: 'bad_email' })
    expect(await vc.readIdentity(project.id)).toEqual({ ok: true, name: null, email: null })

    // A flag-like name is stored as text, never read as an option.
    expect(await vc.setIdentity(project.id, '--global', 'ada@example.com')).toEqual({ ok: true })
    expect(await vc.readIdentity(project.id)).toEqual({ ok: true, name: '--global', email: 'ada@example.com' })
    expect(await vc.setIdentity(project.id, ' Ada Lovelace ', 'ada@example.com')).toEqual({ ok: true })
    expect(await vc.readIdentity(project.id)).toEqual({ ok: true, name: 'Ada Lovelace', email: 'ada@example.com' })
    expect((await g(project.root, ['config', '--local', '--get', 'user.name'])).trim()).toBe('Ada Lovelace')
    expect(await storage.projectGit.get(project.id)).toMatchObject({ identitySet: true })
    await expectGlobalUntouched()
  }, 30_000)
})

describe('enable: clone (R7.4, R8.7)', () => {
  it('clones into an empty folder under the parent, registers it, and stores the Remote', async () => {
    const remote = await seededRemote()
    const url = pathToFileURL(remote).href
    const parent = path.join(base, `parent-${++counter}`)
    await mkdir(path.join(parent, 'Cloned'), { recursive: true }) // an existing empty destination is fine

    // file:// is for sample mode only.
    const refused = await service().enable({ kind: 'clone', parentDir: parent, label: 'Cloned', remoteUrl: url })
    expect(refused).toMatchObject({ ok: false, reason: 'invalid_remote' })

    const vc = service({ allowFileRemote: () => true })
    const res = await vc.enable({ kind: 'clone', parentDir: parent, label: 'Cloned', remoteUrl: url })
    expect(res).toMatchObject({ ok: true, mainBranch: 'main' })
    if (!res.ok) return
    const project = await storage.projects.get(res.projectId)
    expect(project).toMatchObject({ label: 'Cloned', root: path.join(parent, 'Cloned'), versionControl: true })
    expect(await exists(path.join(parent, 'Cloned', 'sfdx-project.json'))).toBe(true)
    expect(await storage.projectGit.get(res.projectId)).toMatchObject({
      remoteName: 'origin',
      remoteUrl: url,
      mainBranch: 'main',
      identitySet: false,
    })

    const again = await vc.enable({ kind: 'clone', parentDir: parent, label: 'Cloned 2', remoteUrl: url })
    expect(again).toMatchObject({ ok: true }) // a different destination folder

    await mkdir(path.join(parent, 'Busy'))
    await writeFile(path.join(parent, 'Busy', 'x.txt'), 'x')
    expect(await vc.enable({ kind: 'clone', parentDir: parent, label: 'Busy', remoteUrl: url })).toMatchObject({
      ok: false,
      reason: 'not_empty',
    })
    expect(await vc.enable({ kind: 'clone', parentDir: parent, label: 'cloned', remoteUrl: url })).toMatchObject({
      ok: false,
      reason: 'invalid_label',
    })
    await expectGlobalUntouched()
  }, 60_000)

  it('rejects transports other than https and ssh', async () => {
    const parent = path.join(base, `parent-${++counter}`)
    await mkdir(parent)
    for (const remoteUrl of ['ext::sh -c touch% /tmp/pwned', 'http://example.com/repo.git', '-uhttps://x/y', '/local/path']) {
      expect(await service().enable({ kind: 'clone', parentDir: parent, label: 'X', remoteUrl })).toMatchObject({
        ok: false,
        reason: 'invalid_remote',
      })
    }
  })

  describe('a failing clone', () => {
    let server: Server
    let port: number

    beforeAll(async () => {
      // Plain HTTP behind an https:// URL: the TLS handshake fails at once.
      server = createServer((_req, res) => {
        res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="test"' })
        res.end('Unauthorized')
      })
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      port = (server.address() as AddressInfo).port
    })

    afterAll(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    })

    it('returns a redacted Git error without prompting, and registers nothing', async () => {
      const parent = path.join(base, `parent-${++counter}`)
      await mkdir(parent)
      const res = await service().enable({
        kind: 'clone',
        parentDir: parent,
        label: 'Broken',
        remoteUrl: `https://user:s3cret@127.0.0.1:${port}/org/repo.git`,
      })
      expect(res).toMatchObject({ ok: false, reason: 'git_failed' })
      if (res.ok || res.reason !== 'git_failed') return
      expect(res.message).not.toContain('s3cret')
      expect(await storage.projects.list({ mode: 'cli' })).toEqual([])
      expect(await exists(path.join(parent, 'Broken'))).toBe(false)
    }, 30_000)
  })
})
