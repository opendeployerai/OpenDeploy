import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  expandHome,
  isInsideStaging,
  ProjectPathError,
  realProjectRoot,
  resolveProjectPath,
} from './path'

const DIR_LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir'

let tmp: string
let root: string
let outside: string

beforeEach(async () => {
  tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'od-path-')))
  root = path.join(tmp, 'project')
  outside = path.join(tmp, 'outside')
  await mkdir(path.join(root, 'force-app'), { recursive: true })
  await mkdir(outside, { recursive: true })
  await writeFile(path.join(outside, 'secret.txt'), 'secret')
})

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true })
})

describe('expandHome', () => {
  it('expands a leading ~ to the home directory', () => {
    expect(expandHome('~')).toBe(os.homedir())
    expect(expandHome('~/code/app')).toBe(path.join(os.homedir(), 'code', 'app'))
    expect(expandHome('~\\code')).toBe(path.join(os.homedir(), 'code'))
  })

  it('leaves other paths unchanged', () => {
    expect(expandHome('/abs/~/x')).toBe('/abs/~/x')
    expect(expandHome('~other/x')).toBe('~other/x')
    expect(expandHome('relative')).toBe('relative')
  })
})

describe('realProjectRoot', () => {
  it('returns an absolute, normalized path', async () => {
    const result = await realProjectRoot(path.join(root, 'force-app', '..', '.'))
    expect(path.isAbsolute(result)).toBe(true)
    expect(result).toBe(root)
  })

  it('expands ~ before resolving', async () => {
    expect(await realProjectRoot('~')).toBe(await realpath(os.homedir()))
  })

  it('resolves a directory link (symlink or Windows junction) to its real location', async () => {
    const link = path.join(tmp, 'linked-project')
    await symlink(root, link, DIR_LINK_TYPE)
    expect(await realProjectRoot(link)).toBe(root)
  })

  it('resolves the existing ancestor of a folder that does not exist yet', async () => {
    const link = path.join(tmp, 'linked-parent')
    await symlink(tmp, link, DIR_LINK_TYPE)
    expect(await realProjectRoot(path.join(link, 'new-project'))).toBe(path.join(tmp, 'new-project'))
  })

  it('rejects an empty path', async () => {
    await expect(realProjectRoot('  ')).rejects.toBeInstanceOf(ProjectPathError)
  })
})

describe('resolveProjectPath', () => {
  it('resolves paths inside the root, including the root itself', async () => {
    expect(await resolveProjectPath(root, 'force-app/main/a.cls')).toBe(
      path.join(root, 'force-app', 'main', 'a.cls'),
    )
    expect(await resolveProjectPath(root, '')).toBe(root)
    expect(await resolveProjectPath(root, '.')).toBe(root)
    expect(await resolveProjectPath(root, path.join(root, 'force-app'))).toBe(path.join(root, 'force-app'))
  })

  it('rejects .. escapes and absolute paths outside the root', async () => {
    await expect(resolveProjectPath(root, '../outside/secret.txt')).rejects.toBeInstanceOf(ProjectPathError)
    await expect(resolveProjectPath(root, 'force-app/../../x')).rejects.toBeInstanceOf(ProjectPathError)
    await expect(resolveProjectPath(root, outside)).rejects.toBeInstanceOf(ProjectPathError)
    await expect(resolveProjectPath(root, 'a\0b')).rejects.toBeInstanceOf(ProjectPathError)
  })

  it('rejects a sibling folder whose name starts with the root name', async () => {
    await mkdir(`${root}-other`)
    await expect(resolveProjectPath(root, `../${path.basename(root)}-other/x`)).rejects.toBeInstanceOf(
      ProjectPathError,
    )
  })

  it('allows names that merely start with two dots', async () => {
    expect(await resolveProjectPath(root, '..hidden')).toBe(path.join(root, '..hidden'))
  })

  it('rejects an existing target reached through a directory link that points outside', async () => {
    await symlink(outside, path.join(root, 'force-app', 'escape'), DIR_LINK_TYPE)
    await expect(resolveProjectPath(root, 'force-app/escape/secret.txt')).rejects.toBeInstanceOf(
      ProjectPathError,
    )
    await expect(resolveProjectPath(root, 'force-app/escape')).rejects.toBeInstanceOf(ProjectPathError)
  })

  it('rejects a new file under a directory link that points outside', async () => {
    await symlink(outside, path.join(root, 'escape'), DIR_LINK_TYPE)
    await expect(resolveProjectPath(root, 'escape/new-file.txt')).rejects.toBeInstanceOf(ProjectPathError)
  })

  it('allows a directory link that stays inside the root', async () => {
    await symlink(path.join(root, 'force-app'), path.join(root, 'alias'), DIR_LINK_TYPE)
    expect(await resolveProjectPath(root, 'alias')).toBe(path.join(root, 'alias'))
  })

  it('rejects a file symlink that points outside', async (ctx) => {
    try {
      await symlink(path.join(outside, 'secret.txt'), path.join(root, 'secret-link.txt'), 'file')
    } catch (error) {
      // File symlinks need Developer Mode or admin rights on Windows.
      if ((error as NodeJS.ErrnoException).code === 'EPERM') ctx.skip()
      throw error
    }
    await expect(resolveProjectPath(root, 'secret-link.txt')).rejects.toBeInstanceOf(ProjectPathError)
  })

  it('accepts a root given through a link', async () => {
    const link = path.join(tmp, 'root-link')
    await symlink(root, link, DIR_LINK_TYPE)
    expect(await resolveProjectPath(link, 'force-app')).toBe(path.join(link, 'force-app'))
  })
})

describe('isInsideStaging', () => {
  it('is true for the staging folder and anything inside it', async () => {
    const dataDir = path.join(tmp, 'data')
    expect(isInsideStaging(path.join(dataDir, 'staging'), dataDir)).toBe(true)
    expect(isInsideStaging(path.join(dataDir, 'staging', 'abc', 'proj'), dataDir)).toBe(true)
  })

  it('is false for paths outside the staging folder', () => {
    const dataDir = path.join(tmp, 'data')
    expect(isInsideStaging(dataDir, dataDir)).toBe(false)
    expect(isInsideStaging(path.join(dataDir, 'staging-other'), dataDir)).toBe(false)
    expect(isInsideStaging(root, dataDir)).toBe(false)
  })

  it('is true for a link that resolves into the staging folder', async () => {
    const dataDir = path.join(tmp, 'data')
    await mkdir(path.join(dataDir, 'staging', 'proj'), { recursive: true })
    const link = path.join(tmp, 'sneaky')
    await symlink(path.join(dataDir, 'staging', 'proj'), link, DIR_LINK_TYPE)
    expect(isInsideStaging(link, dataDir)).toBe(true)
  })
})
