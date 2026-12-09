import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resetConfigForTests } from '@/lib/config'
import { resetSfLocationForTests } from '@/lib/salesforce/cli-locate'
import { StorageNotFoundError } from '@/lib/storage'
import { MemoryStorage } from '@/lib/storage/memory'
import { createProjectRegistry, projectFolderName, validateProjectLabel } from './registry'

const FAKE_SF = path.resolve(__dirname, '../../test/fixtures/fake-sf.mjs')
const savedSfPath = process.env.OPENDEPLOY_SF_PATH

let tmp: string
let storage: MemoryStorage

function registry(mode: 'cli' | 'sample' = 'cli') {
  return createProjectRegistry({
    storage: () => storage,
    mode: () => mode,
    dataDir: () => path.join(tmp, 'data'),
  })
}

async function writeProject(dir: string, packageDirectories: unknown = [{ path: 'force-app', default: true }]) {
  await mkdir(path.join(dir, 'force-app', 'main', 'default'), { recursive: true })
  await writeFile(path.join(dir, 'sfdx-project.json'), JSON.stringify({ packageDirectories }))
}

beforeEach(async () => {
  process.env.OPENDEPLOY_SF_PATH = FAKE_SF
  resetConfigForTests()
  resetSfLocationForTests()
  tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'opendeploy-registry-')))
  storage = new MemoryStorage()
})

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true })
})

afterAll(() => {
  if (savedSfPath === undefined) delete process.env.OPENDEPLOY_SF_PATH
  else process.env.OPENDEPLOY_SF_PATH = savedSfPath
  resetConfigForTests()
  resetSfLocationForTests()
})

describe('validateProjectLabel', () => {
  it('accepts and trims a valid label', () => {
    expect(validateProjectLabel('  My App  ', [])).toEqual({ ok: true, label: 'My App' })
    expect(validateProjectLabel('x'.repeat(40), [])).toEqual({ ok: true, label: 'x'.repeat(40) })
  })

  it('names the broken rule', () => {
    expect(validateProjectLabel('   ', [])).toEqual({ ok: false, rule: 'empty' })
    expect(validateProjectLabel('x'.repeat(41), [])).toEqual({ ok: false, rule: 'too_long' })
    expect(validateProjectLabel('my app', ['My App'])).toEqual({ ok: false, rule: 'duplicate' })
  })
})

describe('projectFolderName', () => {
  it('replaces characters not allowed in folder names', () => {
    expect(projectFolderName('Sales: Q3/Q4')).toBe('Sales- Q3-Q4')
    expect(projectFolderName('...')).toBeNull()
    expect(projectFolderName('CON')).toBeNull()
  })
})

describe('Project_Registry', () => {
  it('creates a project into an empty folder with sf project generate and registers it', async () => {
    const reg = registry()
    await mkdir(path.join(tmp, 'parent', 'My App'), { recursive: true })

    const result = await reg.create({ parentDir: path.join(tmp, 'parent'), label: 'My App' })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    const root = path.join(tmp, 'parent', 'My App')
    expect(result.project).toMatchObject({ label: 'My App', root, defaultPackageDir: 'force-app', mode: 'cli' })
    expect(JSON.parse(await readFile(path.join(root, 'sfdx-project.json'), 'utf8')).packageDirectories).toHaveLength(1)
    expect(await reg.list()).toEqual([{ ...result.project, availability: { available: true } }])
  })

  it('rejects creating into a non-empty folder without running the CLI', async () => {
    const target = path.join(tmp, 'parent', 'Busy')
    await mkdir(target, { recursive: true })
    await writeFile(path.join(target, 'notes.txt'), 'keep me')
    let ran = false
    const reg = createProjectRegistry({
      storage: () => storage,
      mode: () => 'cli',
      dataDir: () => path.join(tmp, 'data'),
      runSf: async () => {
        ran = true
        return { ok: true, result: undefined as never, warnings: [] }
      },
    })

    const result = await reg.create({ parentDir: path.join(tmp, 'parent'), label: 'Busy' })

    expect(result).toMatchObject({ ok: false, reason: 'folder_not_empty', message: 'The folder already contains files.' })
    expect(ran).toBe(false)
    expect(await readdir(target)).toEqual(['notes.txt'])
  })

  it('creates a project in sample mode without running the CLI (R16.1)', async () => {
    let ran = false
    const reg = createProjectRegistry({
      storage: () => storage,
      mode: () => 'sample',
      dataDir: () => path.join(tmp, 'data'),
      runSf: async () => {
        ran = true
        return { ok: true, result: undefined as never, warnings: [] }
      },
    })

    const result = await reg.create({ parentDir: path.join(tmp, 'parent'), label: 'Sample App' })

    expect(ran).toBe(false)
    expect(result).toMatchObject({ ok: true, project: { label: 'Sample App', root: path.join(tmp, 'parent', 'Sample App'), defaultPackageDir: 'force-app', mode: 'sample' } })
    expect((await stat(path.join(tmp, 'parent', 'Sample App', 'force-app', 'main', 'default'))).isDirectory()).toBe(true)
  })

  it('reports a CLI failure from sf project generate', async () => {
    const result = await registry().create({ parentDir: tmp, label: 'fail-generate' })
    expect(result).toMatchObject({ ok: false, reason: 'cli_error', message: 'Could not generate the project' })
    expect(await storage.projects.list({ mode: 'cli' })).toEqual([])
  })

  it('registers an existing project with its realpath root and default package directory', async () => {
    const dir = path.join(tmp, 'existing')
    await writeProject(dir, [{ path: 'common' }, { path: './force-app/', default: true }])

    const result = await registry().register({ root: path.join(dir, '.', 'sub', '..'), label: 'Existing' })

    expect(result).toMatchObject({ ok: true, project: { root: dir, label: 'Existing', defaultPackageDir: 'force-app' } })
  })

  it('rejects a folder that is not a Salesforce DX project', async () => {
    const dir = path.join(tmp, 'plain')
    await mkdir(dir)
    const result = await registry().register({ root: dir, label: 'Plain' })
    expect(result).toMatchObject({
      ok: false,
      reason: 'not_a_project',
      message: 'This folder is not a Salesforce DX project.',
    })
  })

  it('rejects an invalid label, a duplicate root, a nested root, and a staging root', async () => {
    const reg = registry()
    const dir = path.join(tmp, 'p1')
    await writeProject(dir)
    await writeProject(path.join(dir, 'inner'))
    await writeProject(path.join(tmp, 'data', 'staging', 'x'))
    expect((await reg.register({ root: dir, label: 'One' })).ok).toBe(true)

    expect(await reg.register({ root: dir, label: '' })).toMatchObject({ reason: 'invalid_label', rule: 'empty' })
    expect(await reg.register({ root: dir, label: 'one' })).toMatchObject({ reason: 'invalid_label', rule: 'duplicate' })
    expect(await reg.register({ root: dir, label: 'Two' })).toMatchObject({ reason: 'root_taken' })
    expect(await reg.register({ root: path.join(dir, 'inner'), label: 'Two' })).toMatchObject({
      reason: 'root_inside_project',
    })
    expect(await reg.register({ root: path.join(tmp, 'data', 'staging', 'x'), label: 'Two' })).toMatchObject({
      reason: 'inside_staging',
    })
  })

  it('reports missing_root and not_a_project availability', async () => {
    const reg = registry()
    const gone = path.join(tmp, 'gone')
    const broken = path.join(tmp, 'broken')
    await writeProject(gone)
    await writeProject(broken)
    await reg.register({ root: gone, label: 'Gone' })
    await reg.register({ root: broken, label: 'Broken' })
    await rm(gone, { recursive: true })
    await rm(path.join(broken, 'sfdx-project.json'))

    const list = await reg.list()

    expect(list.map((p) => [p.label, p.availability])).toEqual([
      ['Gone', { available: false, reason: 'missing_root' }],
      ['Broken', { available: false, reason: 'not_a_project' }],
    ])
  })

  it('removes only the registration and leaves the files on disk', async () => {
    const reg = registry()
    const dir = path.join(tmp, 'keep')
    await writeProject(dir)
    const result = await reg.register({ root: dir, label: 'Keep' })
    if (!result.ok) throw new Error(result.message)

    await reg.remove(result.project.id)

    expect(await reg.get(result.project.id)).toBeNull()
    expect(await reg.list()).toEqual([])
    expect(await readdir(dir)).toEqual(expect.arrayContaining(['force-app', 'sfdx-project.json']))
    await expect(reg.remove(result.project.id)).rejects.toBeInstanceOf(StorageNotFoundError)
  })

  it('keeps projects of the other mode out of get and list', async () => {
    const dir = path.join(tmp, 'sample')
    await writeProject(dir)
    const result = await registry('sample').register({ root: dir, label: 'Sample' })
    if (!result.ok) throw new Error(result.message)

    expect(await registry('cli').get(result.project.id)).toBeNull()
    expect(await registry('cli').list()).toEqual([])
  })
})

describe('Project_Registry access-level hooks (R6.4, R6.5)', () => {
  it('gives a project saved while Agent_Access is on full-with-approval, and drops it on remove', async () => {
    await storage.agentSettings.set({ enabled: true })
    const dir = path.join(tmp, 'on')
    await writeProject(dir)
    const result = await registry().register({ root: dir, label: 'On' })
    if (!result.ok) throw new Error(result.message)

    expect(await storage.accessLevels.get('project', result.project.id)).toBe('full-with-approval')
    await registry().remove(result.project.id)
    expect(await storage.accessLevels.get('project', result.project.id)).toBeNull()
  })

  it('stores no level for a project saved while Agent_Access is off', async () => {
    const dir = path.join(tmp, 'off')
    await writeProject(dir)
    const result = await registry().register({ root: dir, label: 'Off' })
    if (!result.ok) throw new Error(result.message)

    expect(await storage.accessLevels.get('project', result.project.id)).toBeNull()
  })
})
