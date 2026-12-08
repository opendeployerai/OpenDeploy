/**
 * Route tests for the Git routes (task 17.3) against real temporary repositories, in sample mode with
 * MemoryStorage. Git's global and system config are isolated: HOME points at a temp folder whose
 * `.gitconfig` (GIT_CONFIG_GLOBAL) has no identity, and GIT_CONFIG_NOSYSTEM keeps the machine's
 * system config out. Identities in these tests are always local to a temp repository.
 */

import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { resetConfigForTests } from '@/lib/config'
import { runGit } from '@/lib/git/runner'
import { getProjectLock } from '@/lib/projects/lock'
import { resetStorageForTests, setStorageForTests } from '@/lib/storage'
import { MemoryStorage } from '@/lib/storage/memory'

import * as projectsRoute from './projects/route'
import * as vcRoute from './projects/[id]/vc/route'
import * as gitRoute from './projects/[id]/git/route'
import * as diffRoute from './projects/[id]/git/diff/route'
import * as stageRoute from './projects/[id]/git/stage/route'
import * as commitRoute from './projects/[id]/git/commit/route'
import * as branchRoute from './projects/[id]/git/branch/route'
import * as fetchRoute from './projects/[id]/git/fetch/route'
import * as pullRoute from './projects/[id]/git/pull/route'
import * as pushRoute from './projects/[id]/git/push/route'
import * as identityRoute from './projects/[id]/git/identity/route'

const BASE_URL = 'http://127.0.0.1:3000'
const ENV_KEYS = ['HOME', 'USERPROFILE', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'OPENDEPLOY_ORG_SOURCE', 'OPENDEPLOY_DATA_DIR'] as const
const GLOBAL_CONFIG_TEXT = '# global config owned by the Local_User; must stay unchanged\n[core]\n\tautocrlf = false\n'
const IDENTITY = { name: 'Test User', email: 'test@example.com' }
const savedEnv: Record<string, string | undefined> = {}

let base: string
let globalConfig: string
let parent: string
let counter = 0

// Response bodies are inspected loosely in these tests.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>
type Ctx = { params: Promise<{ id: string }> }
const ctx = (id: string): Ctx => ({ params: Promise.resolve({ id }) })

function req(method: string, url: string, body?: unknown): Request {
  return new Request(`${BASE_URL}${url}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

type Handler = (request: Request, context: Ctx) => Promise<Response>

async function call(handler: Handler, method: string, id: string, sub: string, body?: unknown) {
  const response = await handler(req(method, `/api/projects/${id}${sub}`, body), ctx(id))
  return { status: response.status, body: (await response.json()) as Json }
}

/** Runs a setup git command anywhere under `base`. */
async function g(cwd: string, args: string[]): Promise<string> {
  const res = await runGit({ args, cwd, class: 'local' }, { allowedRoots: [base] })
  if (!res.ok) throw new Error(`git ${args.join(' ')} failed: ${res.error.message}`)
  return res.stdout
}

async function writeDx(dir: string): Promise<void> {
  await mkdir(path.join(dir, 'force-app', 'main', 'default', 'classes'), { recursive: true })
  await writeFile(path.join(dir, 'sfdx-project.json'), JSON.stringify({ packageDirectories: [{ path: 'force-app', default: true }] }))
  await writeFile(path.join(dir, 'force-app', 'main', 'default', 'classes', 'A.cls'), 'public class A {}\n')
}

const CLASS_FILE = 'force-app/main/default/classes/A.cls'

async function registerProject(label: string): Promise<{ id: string; root: string }> {
  const root = path.join(parent, `p${++counter}`)
  await writeDx(root)
  const response = await projectsRoute.POST(req('POST', '/api/projects', { kind: 'register', root, label }))
  expect(response.status).toBe(201)
  return { id: (await response.json()).project.id, root }
}

/** A registered project with Version_Control on (init, with a local identity). */
async function vcProject(label: string): Promise<{ id: string; root: string }> {
  const project = await registerProject(label)
  const res = await call(vcRoute.POST, 'POST', project.id, '/vc', { kind: 'init', identity: IDENTITY })
  expect(res.status).toBe(200)
  return project
}

/** A bare Remote whose `main` holds a Salesforce DX project. */
async function seededRemote(): Promise<string> {
  const seed = path.join(base, `seed-${++counter}`)
  await writeDx(seed)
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

async function cloneProject(label: string) {
  const remote = await seededRemote()
  const response = await projectsRoute.POST(
    req('POST', '/api/projects', { kind: 'clone', parentDir: parent, label, remoteUrl: pathToFileURL(remote).href }),
  )
  return { remote, response, body: (await response.json()) as Json }
}

beforeAll(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'od-git-routes-')))
  const home = path.join(base, 'home')
  await mkdir(home)
  globalConfig = path.join(home, '.gitconfig')
  await writeFile(globalConfig, GLOBAL_CONFIG_TEXT)
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key]
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.GIT_CONFIG_GLOBAL = globalConfig
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  process.env.OPENDEPLOY_ORG_SOURCE = 'sample'
  process.env.OPENDEPLOY_DATA_DIR = path.join(base, 'data')
  resetConfigForTests()
})

afterAll(async () => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  resetConfigForTests()
  await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

beforeEach(async () => {
  parent = path.join(base, `parent-${++counter}`)
  await mkdir(parent)
  setStorageForTests(new MemoryStorage())
})

afterEach(() => {
  resetStorageForTests()
})

describe('guards', () => {
  it('rejects unknown projects (404) and projects with Version_Control off (409)', async () => {
    expect((await call(gitRoute.GET, 'GET', 'nope', '/git')).status).toBe(404)
    const project = await registerProject('Off')
    const res = await call(gitRoute.GET, 'GET', project.id, '/git')
    expect(res.status).toBe(409)
    expect(res.body.code).toBe('version_control_off')
    expect((await call(commitRoute.POST, 'POST', project.id, '/git/commit', { message: 'x' })).body.code).toBe('version_control_off')
  })

  it('rejects an unavailable project (409) and a busy project (409 project_busy)', async () => {
    const project = await vcProject('Busy')
    const held = await getProjectLock().acquire(project.id, 'promotion P0001')
    expect(held.ok).toBe(true)
    try {
      const busy = await call(stageRoute.POST, 'POST', project.id, '/git/stage', { op: 'stage', paths: [CLASS_FILE] })
      expect(busy.status).toBe(409)
      expect(busy.body.code).toBe('project_busy')
      expect(busy.body.heldBy.operation).toBe('promotion P0001')
    } finally {
      if (held.ok) await held.release()
    }
    await rm(project.root, { recursive: true, force: true })
    const gone = await call(gitRoute.GET, 'GET', project.id, '/git')
    expect(gone.status).toBe(409)
    expect(gone.body.code).toBe('project_unavailable')
  })
})

describe('version control toggle (R7)', () => {
  it('asks for an identity, initializes, then turns off keeping .git (R7.2, R7.5, R24.2)', async () => {
    const project = await registerProject('Toggle')
    const needs = await call(vcRoute.POST, 'POST', project.id, '/vc', { kind: 'init' })
    expect(needs.status).toBe(409)
    expect(needs.body).toMatchObject({ code: 'identity_required', missing: ['name', 'email'] })

    expect((await call(vcRoute.POST, 'POST', project.id, '/vc', { kind: 'init', identity: { name: 'A', email: 'nope' } })).status).toBe(400)
    expect((await call(vcRoute.POST, 'POST', project.id, '/vc', { kind: 'bogus' })).status).toBe(400)

    const on = await call(vcRoute.POST, 'POST', project.id, '/vc', { kind: 'init', identity: IDENTITY })
    expect(on.status).toBe(200)
    expect(on.body).toMatchObject({ mainBranch: 'main', project: { versionControl: true } })

    const again = await call(vcRoute.POST, 'POST', project.id, '/vc', { kind: 'init', identity: IDENTITY })
    expect(again.status).toBe(409)
    expect(again.body.code).toBe('already_repo')

    const off = await call(vcRoute.POST, 'POST', project.id, '/vc', { kind: 'off' })
    expect(off.status).toBe(200)
    expect(off.body.project.versionControl).toBe(false)
    expect((await call(gitRoute.GET, 'GET', project.id, '/git')).body.code).toBe('version_control_off')

    const adopted = await call(vcRoute.POST, 'POST', project.id, '/vc', { kind: 'adopt' })
    expect(adopted.status).toBe(200)
    expect(adopted.body).toMatchObject({ mainBranch: 'main', project: { versionControl: true } })
    expect(await readFile(globalConfig, 'utf8')).toBe(GLOBAL_CONFIG_TEXT)
  })

  it('adopt on a folder that is not a repository is 409; unknown project is 404', async () => {
    const project = await registerProject('Adopt')
    const res = await call(vcRoute.POST, 'POST', project.id, '/vc', { kind: 'adopt' })
    expect(res.status).toBe(409)
    expect(res.body.code).toBe('not_a_repo')
    expect((await call(vcRoute.POST, 'POST', 'nope', '/vc', { kind: 'off' })).status).toBe(404)
  })

  it('clones a Remote, registers the folder with Version_Control on (R7.4)', async () => {
    const { response, body } = await cloneProject('Cloned')
    expect(response.status).toBe(201)
    expect(body.project).toMatchObject({ label: 'Cloned', versionControl: true, availability: { available: true } })
    expect(body.mainBranch).toBe('main')
    const git = await call(gitRoute.GET, 'GET', body.project.id, '/git')
    expect(git.body.hasRemote).toBe(true)
    expect(git.body.remotes[0].name).toBe('origin')
  })

  it('refuses a clone with a disallowed URL (400) or a taken folder (409)', async () => {
    const bad = await projectsRoute.POST(
      req('POST', '/api/projects', { kind: 'clone', parentDir: parent, label: 'Bad', remoteUrl: 'ftp://example.com/x.git' }),
    )
    expect(bad.status).toBe(400)
    expect((await bad.json()).code).toBe('invalid_remote')

    await mkdir(path.join(parent, 'Full'))
    await writeFile(path.join(parent, 'Full', 'x.txt'), 'x')
    const remote = await seededRemote()
    const full = await projectsRoute.POST(
      req('POST', '/api/projects', { kind: 'clone', parentDir: parent, label: 'Full', remoteUrl: pathToFileURL(remote).href }),
    )
    expect(full.status).toBe(409)
    expect((await full.json()).code).toBe('not_empty')
  })
})

describe('status, diff, stage, and commit (R9, R10, R24)', () => {
  it('reads status, diffs, stages, unstages, and commits', async () => {
    const project = await vcProject('Flow')
    const clean = await call(gitRoute.GET, 'GET', project.id, '/git?refresh=1')
    expect(clean.status).toBe(200)
    expect(clean.body).toMatchObject({ currentBranch: 'main', hasRemote: false, identitySet: true })
    expect(clean.body.branches).toEqual([{ name: 'main', current: true, upstream: null }])
    expect(clean.body.status.staged).toEqual([])

    await writeFile(path.join(project.root, CLASS_FILE), 'public class A { Integer x; }\n')
    const dirty = await call(gitRoute.GET, 'GET', project.id, '/git')
    expect(dirty.body.status.changed.map((f: { path: string }) => f.path)).toEqual([CLASS_FILE])

    const diff = await call(diffRoute.GET, 'GET', project.id, `/git/diff?path=${encodeURIComponent(CLASS_FILE)}`)
    expect(diff.status).toBe(200)
    expect(diff.body.diff).toContain('+public class A { Integer x; }')
    expect((await call(diffRoute.GET, 'GET', project.id, '/git/diff')).status).toBe(400)
    expect((await call(diffRoute.GET, 'GET', project.id, '/git/diff?path=..%2Foutside.txt')).status).toBe(400)

    expect((await call(commitRoute.POST, 'POST', project.id, '/git/commit', { message: 'x' })).body.code).toBe('nothing_staged')
    expect((await call(commitRoute.POST, 'POST', project.id, '/git/commit', { message: '   ' })).body.code).toBe('empty_message')

    expect((await call(stageRoute.POST, 'POST', project.id, '/git/stage', { op: 'stage', paths: [] })).status).toBe(400)
    expect((await call(stageRoute.POST, 'POST', project.id, '/git/stage', { op: 'stage', paths: ['../x'] })).status).toBe(400)
    expect((await call(stageRoute.POST, 'POST', project.id, '/git/stage', { op: 'stage', paths: [CLASS_FILE] })).status).toBe(200)
    const staged = await call(diffRoute.GET, 'GET', project.id, `/git/diff?path=${encodeURIComponent(CLASS_FILE)}&staged=1`)
    expect(staged.body.diff).toContain('+public class A { Integer x; }')

    expect((await call(stageRoute.POST, 'POST', project.id, '/git/stage', { op: 'unstage', paths: [CLASS_FILE] })).status).toBe(200)
    expect((await call(gitRoute.GET, 'GET', project.id, '/git')).body.status.staged).toEqual([])

    await call(stageRoute.POST, 'POST', project.id, '/git/stage', { op: 'stage', paths: [CLASS_FILE] })
    const committed = await call(commitRoute.POST, 'POST', project.id, '/git/commit', { message: 'Add field' })
    expect(committed.status).toBe(201)
    expect(committed.body.commit).toMatchObject({ branch: 'main' })
    expect(committed.body.commit.sha).toMatch(/^[0-9a-f]{7,64}$/)
    expect((await call(gitRoute.GET, 'GET', project.id, '/git')).body.status.changed).toEqual([])
  })

  it('requires an identity before committing, then validates and saves one locally (R24.2–R24.5)', async () => {
    const project = await registerProject('Identity')
    await g(project.root, ['init', '-b', 'main'])
    await g(project.root, ['add', '--all'])
    expect((await call(vcRoute.POST, 'POST', project.id, '/vc', { kind: 'adopt' })).status).toBe(200)

    const read = await call(identityRoute.GET, 'GET', project.id, '/git/identity')
    expect(read.body).toEqual({ name: null, email: null, identitySet: false })
    expect((await call(gitRoute.GET, 'GET', project.id, '/git')).body.identitySet).toBe(false)

    const blocked = await call(commitRoute.POST, 'POST', project.id, '/git/commit', { message: 'First' })
    expect(blocked.status).toBe(409)
    expect(blocked.body).toMatchObject({ code: 'identity_required', missing: ['name', 'email'] })

    const badName = await call(identityRoute.POST, 'POST', project.id, '/git/identity', { name: ' ', email: 'a@b.c' })
    expect(badName.status).toBe(400)
    expect(badName.body.code).toBe('empty_name')
    const badEmail = await call(identityRoute.POST, 'POST', project.id, '/git/identity', { name: 'A', email: 'a@b@c' })
    expect(badEmail.status).toBe(400)
    expect(badEmail.body.code).toBe('bad_email')

    expect((await call(identityRoute.POST, 'POST', project.id, '/git/identity', IDENTITY)).status).toBe(200)
    expect((await call(identityRoute.GET, 'GET', project.id, '/git/identity')).body).toEqual({ ...IDENTITY, identitySet: true })
    expect((await call(commitRoute.POST, 'POST', project.id, '/git/commit', { message: 'First' })).status).toBe(201)
    expect(await readFile(globalConfig, 'utf8')).toBe(GLOBAL_CONFIG_TEXT)
  })
})

describe('branches (R10.5–R10.7)', () => {
  it('creates and switches branches, refuses invalid names and a dirty switch', async () => {
    const project = await vcProject('Branches')
    const created = await call(branchRoute.POST, 'POST', project.id, '/git/branch', { op: 'create', name: 'topic' })
    expect(created.status).toBe(201)
    expect((await call(gitRoute.GET, 'GET', project.id, '/git')).body.currentBranch).toBe('topic')

    const invalid = await call(branchRoute.POST, 'POST', project.id, '/git/branch', { op: 'create', name: '-x' })
    expect(invalid.status).toBe(400)
    expect(invalid.body.code).toBe('invalid_branch')

    // A commit on `topic` that touches A.cls, then an uncommitted edit of A.cls on `main` blocks the switch back.
    await writeFile(path.join(project.root, CLASS_FILE), 'public class A { Integer t; }\n')
    await call(stageRoute.POST, 'POST', project.id, '/git/stage', { op: 'stage', paths: [CLASS_FILE] })
    expect((await call(commitRoute.POST, 'POST', project.id, '/git/commit', { message: 'topic work' })).status).toBe(201)
    expect((await call(branchRoute.POST, 'POST', project.id, '/git/branch', { op: 'switch', name: 'main' })).status).toBe(200)
    await writeFile(path.join(project.root, CLASS_FILE), 'public class A { Integer m; }\n')

    const dirty = await call(branchRoute.POST, 'POST', project.id, '/git/branch', { op: 'switch', name: 'topic' })
    expect(dirty.status).toBe(409)
    expect(dirty.body.code).toBe('dirty_tree')
    expect(await readFile(path.join(project.root, CLASS_FILE), 'utf8')).toBe('public class A { Integer m; }\n')
  })
})

describe('fetch, pull, and push (R11)', () => {
  it('is 409 no_remote without a Remote', async () => {
    const project = await vcProject('NoRemote')
    for (const [route, sub] of [
      [fetchRoute.POST, '/git/fetch'],
      [pullRoute.POST, '/git/pull'],
      [pushRoute.POST, '/git/push'],
    ] as const) {
      const res = await call(route, 'POST', project.id, sub)
      expect(res.status).toBe(409)
      expect(res.body.code).toBe('no_remote')
    }
  })

  it('pushes, pulls, and reports a diverged pull as 409 non_fast_forward', async () => {
    const { remote, body } = await cloneProject('Sync')
    const id = body.project.id as string
    const root = body.project.root as string
    await g(root, ['config', '--local', 'user.name', IDENTITY.name])
    await g(root, ['config', '--local', 'user.email', IDENTITY.email])

    const fetched = await call(fetchRoute.POST, 'POST', id, '/git/fetch')
    expect(fetched.status).toBe(200)
    expect(fetched.body.remote).toBe('origin')
    expect((await call(fetchRoute.POST, 'POST', id, '/git/fetch', { remote: 'missing' })).body.code).toBe('no_remote')

    const upToDate = await call(pullRoute.POST, 'POST', id, '/git/pull')
    expect(upToDate.status).toBe(200)
    expect(upToDate.body.updated).toBe(false)

    await writeFile(path.join(root, CLASS_FILE), 'public class A { Integer l; }\n')
    await call(stageRoute.POST, 'POST', id, '/git/stage', { op: 'stage', paths: [CLASS_FILE] })
    expect((await call(commitRoute.POST, 'POST', id, '/git/commit', { message: 'local' })).status).toBe(201)
    const pushed = await call(pushRoute.POST, 'POST', id, '/git/push')
    expect(pushed.status).toBe(200)
    expect(pushed.body).toMatchObject({ branch: 'main', setUpstream: false })

    // Another clone pushes a commit; the project commits differently, so a pull cannot fast-forward.
    const other = path.join(base, `other-${++counter}`)
    await g(base, ['clone', '--', remote, other])
    await g(other, ['config', '--local', 'user.name', 'Other'])
    await g(other, ['config', '--local', 'user.email', 'other@example.com'])
    await writeFile(path.join(other, 'README.md'), 'other\n')
    await g(other, ['add', '--all'])
    await g(other, ['commit', '--message=other'])
    await g(other, ['push', 'origin', 'main'])

    await writeFile(path.join(root, 'local.txt'), 'local\n')
    await call(stageRoute.POST, 'POST', id, '/git/stage', { op: 'stage', paths: ['local.txt'] })
    expect((await call(commitRoute.POST, 'POST', id, '/git/commit', { message: 'local 2' })).status).toBe(201)
    expect((await call(fetchRoute.POST, 'POST', id, '/git/fetch')).status).toBe(200)

    const diverged = await call(pullRoute.POST, 'POST', id, '/git/pull')
    expect(diverged.status).toBe(409)
    expect(diverged.body.code).toBe('non_fast_forward')
    const rejected = await call(pushRoute.POST, 'POST', id, '/git/push')
    expect(rejected.status).toBe(409)
    expect(rejected.body.code).toBe('non_fast_forward')
  })

  it('needs a confirmed Remote to push a branch without an upstream', async () => {
    const { body } = await cloneProject('Upstream')
    const id = body.project.id as string
    const root = body.project.root as string
    await g(root, ['config', '--local', 'user.name', IDENTITY.name])
    await g(root, ['config', '--local', 'user.email', IDENTITY.email])
    expect((await call(branchRoute.POST, 'POST', id, '/git/branch', { op: 'create', name: 'topic' })).status).toBe(201)

    const missing = await call(pushRoute.POST, 'POST', id, '/git/push')
    expect(missing.status).toBe(409)
    expect(missing.body.code).toBe('no_upstream')

    const set = await call(pushRoute.POST, 'POST', id, '/git/push', { setUpstream: { remote: 'origin' } })
    expect(set.status).toBe(200)
    expect(set.body).toMatchObject({ branch: 'topic', setUpstream: true, upstream: 'origin/topic' })
  })
})
