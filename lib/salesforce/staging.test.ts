import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  createStagingProject,
  removeStagingProject,
  resolveStagingPath,
  selectStaleFolders,
  STALE_AFTER_MS,
  StagingPathError,
  stagingRoot,
} from './staging'

let dataDir: string

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-staging-'))
})

afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true })
})

describe('stagingRoot', () => {
  it('is the staging folder of the data directory', () => {
    expect(stagingRoot(dataDir)).toBe(path.join(dataDir, 'staging'))
  })
})

describe('resolveStagingPath', () => {
  it('resolves a UUID name to a folder directly inside the root', () => {
    const root = stagingRoot(dataDir)
    const id = randomUUID()
    expect(resolveStagingPath(root, id)).toBe(path.join(root, id))
  })

  it.each(['', '.', '..', '../escape', 'not-a-uuid', `${randomUUID()}/..`, `../${randomUUID()}`, path.resolve('/tmp')])(
    'rejects %j',
    (name) => {
      expect(() => resolveStagingPath(stagingRoot(dataDir), name)).toThrow(StagingPathError)
    },
  )
})

describe('createStagingProject and removeStagingProject', () => {
  it('writes sfdx-project.json and then deletes the folder', async () => {
    const root = stagingRoot(dataDir)
    const id = randomUUID()
    const dir = await createStagingProject(root, id)

    expect(dir).toBe(path.join(root, id))
    const project = JSON.parse(await readFile(path.join(dir, 'sfdx-project.json'), 'utf8'))
    expect(project).toEqual({
      packageDirectories: [{ path: 'force-app', default: true }],
      sourceApiVersion: '62.0',
    })

    await removeStagingProject(root, id)
    await expect(stat(dir)).rejects.toThrow()
  })

  it('refuses to create or remove a folder with a non-UUID name', async () => {
    const root = stagingRoot(dataDir)
    await expect(createStagingProject(root, '../outside')).rejects.toThrow(StagingPathError)
    await expect(removeStagingProject(root, '..')).rejects.toThrow(StagingPathError)
  })

  it('ignores removing a folder that does not exist', async () => {
    await expect(removeStagingProject(stagingRoot(dataDir), randomUUID())).resolves.toBeUndefined()
  })
})

describe('selectStaleFolders', () => {
  it('returns folders older than 24 hours that are not running', () => {
    const now = 10 * STALE_AFTER_MS
    const folders = [
      { name: 'old-idle', mtimeMs: now - STALE_AFTER_MS - 1 },
      { name: 'old-running', mtimeMs: now - STALE_AFTER_MS - 1 },
      { name: 'exactly-24h', mtimeMs: now - STALE_AFTER_MS },
      { name: 'fresh', mtimeMs: now - 1000 },
    ]
    expect(selectStaleFolders(folders, new Set(['old-running']), now)).toEqual(['old-idle'])
  })
})
