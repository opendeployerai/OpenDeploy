/**
 * Route tests for the project file routes (task 4.6): folder listing, search, file content with
 * highlighting, and the per-file diff against the Retrieve_Snapshot or HEAD. Real temporary
 * projects, sample mode, MemoryStorage. Git's global and system config are isolated as in
 * projects.git.routes.test.ts.
 */

import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { resetConfigForTests } from '@/lib/config'
import { resetStorageForTests, setStorageForTests } from '@/lib/storage'
import { MemoryStorage } from '@/lib/storage/memory'

import * as projectsRoute from './projects/route'
import * as vcRoute from './projects/[id]/vc/route'
import * as filesRoute from './projects/[id]/files/route'
import * as searchRoute from './projects/[id]/files/search/route'
import * as contentRoute from './projects/[id]/files/content/route'
import * as diffRoute from './projects/[id]/files/diff/route'

const BASE_URL = 'http://127.0.0.1:3000'
const ENV_KEYS = ['HOME', 'USERPROFILE', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'OPENDEPLOY_ORG_SOURCE', 'OPENDEPLOY_DATA_DIR'] as const
const savedEnv: Record<string, string | undefined> = {}
const IDENTITY = { name: 'Test User', email: 'test@example.com' }

const CLASS_FILE = 'force-app/main/default/classes/A.cls'
const CLASS_META = 'force-app/main/default/classes/A.cls-meta.xml'
const CLASS_TEXT = 'public class A { String s = \'<b>\'; }\n'
const META_TEXT = '<?xml version="1.0" encoding="UTF-8"?>\n<ApexClass/>\n'

let base: string
let parent: string
let storage: MemoryStorage
let counter = 0

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>
type Ctx = { params: Promise<{ id: string }> }
type Handler = (request: Request, context: Ctx) => Promise<Response>
const ctx = (id: string): Ctx => ({ params: Promise.resolve({ id }) })

function req(method: string, url: string, body?: unknown): Request {
  return new Request(`${BASE_URL}${url}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

async function get(handler: Handler, id: string, sub: string) {
  const response = await handler(req('GET', `/api/projects/${id}${sub}`), ctx(id))
  return { status: response.status, body: (await response.json()) as Json }
}

const sha = (text: string) => createHash('sha256').update(text).digest('hex')

async function registerProject(label: string, namespace?: string): Promise<{ id: string; root: string }> {
  const root = path.join(parent, `p${++counter}`)
  const classes = path.join(root, 'force-app', 'main', 'default', 'classes')
  await mkdir(classes, { recursive: true })
  await writeFile(
    path.join(root, 'sfdx-project.json'),
    JSON.stringify({ packageDirectories: [{ path: 'force-app', default: true }], ...(namespace ? { namespace } : {}) }),
  )
  await writeFile(path.join(classes, 'A.cls'), CLASS_TEXT)
  await writeFile(path.join(classes, 'A.cls-meta.xml'), META_TEXT)
  const response = await projectsRoute.POST(req('POST', '/api/projects', { kind: 'register', root, label }))
  expect(response.status).toBe(201)
  return { id: (await response.json()).project.id, root }
}

/** Records a Retrieve_Snapshot with the given files and contents. */
async function saveSnapshot(projectId: string, files: Record<string, string>): Promise<void> {
  await storage.retrieveSnapshots.save({
    projectId,
    sourceEnvId: null,
    sourceLabel: 'Dev',
    componentIds: [],
    files: Object.entries(files)
      .map(([p, text]) => ({ path: p, sha256: sha(text) }))
      .sort((a, b) => (a.path < b.path ? -1 : 1)),
    finishedAt: '2026-01-01T00:00:00.000Z',
  })
}

const enc = encodeURIComponent

beforeAll(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'od-files-routes-')))
  const home = path.join(base, 'home')
  await mkdir(home)
  const globalConfig = path.join(home, '.gitconfig')
  await writeFile(globalConfig, '[core]\n\tautocrlf = false\n')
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
  storage = new MemoryStorage()
  setStorageForTests(storage)
})

afterEach(() => {
  resetStorageForTests()
})

describe('guards and containment (R5.9)', () => {
  it('returns 404 for an unknown project and 409 for an unavailable one', async () => {
    expect((await get(filesRoute.GET, 'nope', '/files')).status).toBe(404)
    const project = await registerProject('Gone')
    await rm(project.root, { recursive: true, force: true })
    const res = await get(contentRoute.GET, project.id, `/files/content?path=${enc(CLASS_FILE)}`)
    expect(res.status).toBe(409)
    expect(res.body.code).toBe('project_unavailable')
  })

  it('rejects paths outside the Package_Directories and bad queries', async () => {
    const project = await registerProject('Guard')
    for (const p of ['sfdx-project.json', '../outside.txt', 'force-app/../sfdx-project.json']) {
      const content = await get(contentRoute.GET, project.id, `/files/content?path=${enc(p)}`)
      expect(content.status).toBe(400)
      expect(content.body.code).toBe('outside_package')
      expect((await get(diffRoute.GET, project.id, `/files/diff?path=${enc(p)}`)).body.code).toBe('outside_package')
    }
    expect((await get(filesRoute.GET, project.id, `/files?dir=${enc('..')}`)).body.code).toBe('outside_package')
    expect((await get(contentRoute.GET, project.id, '/files/content')).body.code).toBe('invalid_query')
    expect((await get(diffRoute.GET, project.id, '/files/diff?path=')).status).toBe(400)
    expect((await get(contentRoute.GET, project.id, `/files/content?path=${enc('force-app/nope.cls')}`)).status).toBe(404)
    const dirAsFile = await get(contentRoute.GET, project.id, `/files/content?path=${enc('force-app/main')}`)
    expect(dirAsFile.body.code).toBe('not_a_file')
    const fileAsDir = await get(filesRoute.GET, project.id, `/files?dir=${enc(CLASS_FILE)}`)
    expect(fileAsDir.body.code).toBe('not_a_directory')
  })
})

describe('GET /files and /files/search (R5.1-R5.4)', () => {
  it('lists the Package_Directories, then a folder with change marks', async () => {
    const project = await registerProject('Tree')
    const root = await get(filesRoute.GET, project.id, '/files')
    expect(root.status).toBe(200)
    expect(root.body.entries).toEqual([{ name: 'force-app', path: 'force-app', kind: 'dir' }])

    await saveSnapshot(project.id, { [CLASS_FILE]: 'public class A {}\n', [CLASS_META]: META_TEXT })
    const folder = await get(filesRoute.GET, project.id, `/files?dir=${enc('force-app/main/default/classes')}`)
    expect(folder.status).toBe(200)
    expect(folder.body.entries.map((e: Json) => [e.name, e.kind, e.changeKind])).toEqual([
      ['A.cls', 'file', 'modified'],
      ['A.cls-meta.xml', 'file', undefined],
    ])
  })

  it('searches file names', async () => {
    const project = await registerProject('Search')
    const res = await get(searchRoute.GET, project.id, '/files/search?q=meta')
    expect(res.status).toBe(200)
    expect(res.body.paths).toEqual([CLASS_META])
    expect((await get(searchRoute.GET, project.id, '/files/search?q=')).body.paths).toEqual([])
  })
})

describe('GET /files/content (R5.5, R5.6)', () => {
  it('returns highlighted, escaped HTML with line numbers and component info', async () => {
    const project = await registerProject('View', 'myns')
    const res = await get(contentRoute.GET, project.id, `/files/content?path=${enc(CLASS_FILE)}`)
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ path: CLASS_FILE, kind: 'text', language: 'apex', text: CLASS_TEXT })
    expect(res.body.html).toContain('line-number')
    expect(res.body.html).not.toContain('<b>')
    expect(res.body.component).toMatchObject({ type: 'ApexClass', fullName: 'A', displayName: 'A', namespace: null })
    expect(res.body.component.files).toEqual([CLASS_FILE, CLASS_META])
  })

  it('strips the project namespace from component names', async () => {
    const project = await registerProject('Ns', 'myns')
    const file = 'force-app/main/default/classes/myns__Util.cls'
    await writeFile(path.join(project.root, file), 'public class myns__Util {}\n')
    const res = await get(contentRoute.GET, project.id, `/files/content?path=${enc(file)}`)
    expect(res.body.component).toMatchObject({ fullName: 'myns__Util', displayName: 'Util', namespace: 'myns' })
  })

  it('returns only size and kind for a binary file', async () => {
    const project = await registerProject('Bin')
    const file = 'force-app/main/default/logo.bin'
    await writeFile(path.join(project.root, file), Buffer.from([0x89, 0x00, 0x01, 0x02]))
    const res = await get(contentRoute.GET, project.id, `/files/content?path=${enc(file)}`)
    expect(res.body).toMatchObject({ kind: 'binary', size: 4 })
    expect(res.body.text).toBeUndefined()
    expect(res.body.html).toBeUndefined()
  })
})

describe('GET /files/diff against the Retrieve_Snapshot (R4.3, R5.7)', () => {
  it('is 409 no_baseline before any retrieve', async () => {
    const project = await registerProject('NoBase')
    const res = await get(diffRoute.GET, project.id, `/files/diff?path=${enc(CLASS_FILE)}`)
    expect(res.status).toBe(409)
    expect(res.body.code).toBe('no_baseline')
  })

  it('reports unchanged, modified, added, and deleted files', async () => {
    const project = await registerProject('Snap')
    const gone = 'force-app/main/default/classes/Gone.cls'
    await saveSnapshot(project.id, { [CLASS_FILE]: 'public class A {}\n', [CLASS_META]: META_TEXT, [gone]: 'x' })
    const added = 'force-app/main/default/classes/New.cls'
    await writeFile(path.join(project.root, added), 'public class New {}\n')

    const same = await get(diffRoute.GET, project.id, `/files/diff?path=${enc(CLASS_META)}`)
    expect(same.status).toBe(200)
    expect(same.body.baseline).toEqual({ kind: 'retrieve_snapshot', sourceLabel: 'Dev', finishedAt: '2026-01-01T00:00:00.000Z' })
    expect(same.body.before).toEqual({ state: 'text', text: META_TEXT })
    expect(same.body.after).toEqual({ state: 'text', text: META_TEXT })
    expect(same.body.changeKind).toBeUndefined()

    const modified = await get(diffRoute.GET, project.id, `/files/diff?path=${enc(CLASS_FILE)}`)
    expect(modified.body.changeKind).toBe('modified')
    expect(modified.body.before.state).toBe('unavailable')
    expect(modified.body.after).toEqual({ state: 'text', text: CLASS_TEXT })

    const add = await get(diffRoute.GET, project.id, `/files/diff?path=${enc(added)}`)
    expect(add.body).toMatchObject({ changeKind: 'added', before: { state: 'absent' } })

    const del = await get(diffRoute.GET, project.id, `/files/diff?path=${enc(gone)}`)
    expect(del.status).toBe(200)
    expect(del.body).toMatchObject({ changeKind: 'deleted', after: { state: 'absent' } })

    const never = await get(diffRoute.GET, project.id, `/files/diff?path=${enc('force-app/main/default/classes/Never.cls')}`)
    expect(never.status).toBe(404)
  })
})

describe('GET /files/diff against HEAD (R4.3, R5.7)', () => {
  it('reads the baseline with git show HEAD:<path>', async () => {
    const project = await registerProject('Git')
    const init = await vcRoute.POST(req('POST', `/api/projects/${project.id}/vc`, { kind: 'init', identity: IDENTITY }), ctx(project.id))
    expect(init.status).toBe(200)

    const unchanged = await get(diffRoute.GET, project.id, `/files/diff?path=${enc(CLASS_FILE)}`)
    expect(unchanged.status).toBe(200)
    expect(unchanged.body).toMatchObject({ baseline: { kind: 'git_head' }, before: { state: 'text', text: CLASS_TEXT } })
    expect(unchanged.body.changeKind).toBeUndefined()

    await writeFile(path.join(project.root, CLASS_FILE), 'public class A { Integer i; }\n')
    const modified = await get(diffRoute.GET, project.id, `/files/diff?path=${enc(CLASS_FILE)}`)
    expect(modified.body).toMatchObject({
      changeKind: 'modified',
      before: { state: 'text', text: CLASS_TEXT },
      after: { state: 'text', text: 'public class A { Integer i; }\n' },
    })

    const added = 'force-app/main/default/classes/B.cls'
    await writeFile(path.join(project.root, added), 'public class B {}\n')
    expect((await get(diffRoute.GET, project.id, `/files/diff?path=${enc(added)}`)).body).toMatchObject({
      changeKind: 'added',
      before: { state: 'absent' },
    })

    await unlink(path.join(project.root, CLASS_META))
    expect((await get(diffRoute.GET, project.id, `/files/diff?path=${enc(CLASS_META)}`)).body).toMatchObject({
      changeKind: 'deleted',
      before: { state: 'text', text: META_TEXT },
      after: { state: 'absent' },
    })
  })
})
