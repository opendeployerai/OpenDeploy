import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { normalizePackagePath, parseSfdxProject, readSfdxProject } from './sfdx-project'

const project = (body: unknown) => JSON.stringify(body)

describe('parseSfdxProject', () => {
  it('selects the entry marked default', () => {
    const result = parseSfdxProject(
      project({
        packageDirectories: [{ path: 'common' }, { path: 'force-app', default: true }],
        sourceApiVersion: '62.0',
      }),
    )
    expect(result).toEqual({
      ok: true,
      project: {
        packageDirectories: [
          { path: 'common', default: false },
          { path: 'force-app', default: true },
        ],
        defaultPackageDir: { path: 'force-app', default: true },
        sourceApiVersion: '62.0',
      },
    })
  })

  it('falls back to the first entry when none is marked default', () => {
    const result = parseSfdxProject(project({ packageDirectories: [{ path: 'a' }, { path: 'b' }] }))
    expect(result.ok && result.project.defaultPackageDir.path).toBe('a')
    expect(result.ok && result.project.sourceApiVersion).toBeNull()
  })

  it('normalizes paths to forward slashes', () => {
    const result = parseSfdxProject(
      project({ packageDirectories: [{ path: '.\\packages\\core\\', default: true }] }),
    )
    expect(result.ok && result.project.defaultPackageDir.path).toBe('packages/core')
  })

  it('reports invalid JSON', () => {
    expect(parseSfdxProject('{ not json')).toEqual({ ok: false, reason: 'invalid_json' })
  })

  it('reports missing or empty package directories', () => {
    for (const text of [
      project({}),
      project({ packageDirectories: [] }),
      project({ packageDirectories: [{ default: true }, { path: '' }] }),
      project([1, 2]),
      'null',
    ]) {
      expect(parseSfdxProject(text)).toEqual({ ok: false, reason: 'no_package_directories' })
    }
  })

  it('accepts a UTF-8 BOM', () => {
    expect(parseSfdxProject('\uFEFF' + project({ packageDirectories: [{ path: 'x' }] })).ok).toBe(true)
  })
})

describe('normalizePackagePath', () => {
  it('cleans separators and dot prefixes', () => {
    expect(normalizePackagePath('./force-app/main/')).toBe('force-app/main')
    expect(normalizePackagePath('a\\\\b')).toBe('a/b')
    expect(normalizePackagePath('.')).toBe('')
  })
})

describe('readSfdxProject', () => {
  let root: string

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'od-sfdx-'))
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('returns missing when the file does not exist', async () => {
    expect(await readSfdxProject(root)).toEqual({ ok: false, reason: 'missing' })
  })

  it('returns missing when sfdx-project.json is a directory', async () => {
    await mkdir(path.join(root, 'sfdx-project.json'))
    expect(await readSfdxProject(root)).toEqual({ ok: false, reason: 'missing' })
  })

  it('reads and parses the file under the root', async () => {
    await writeFile(
      path.join(root, 'sfdx-project.json'),
      project({ packageDirectories: [{ path: 'force-app', default: true }] }),
    )
    const result = await readSfdxProject(root)
    expect(result.ok && result.project.defaultPackageDir.path).toBe('force-app')
  })

  it('passes parse errors through', async () => {
    await writeFile(path.join(root, 'sfdx-project.json'), '{')
    expect(await readSfdxProject(root)).toEqual({ ok: false, reason: 'invalid_json' })
  })
})
