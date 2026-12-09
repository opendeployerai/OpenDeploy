import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { LocalProject } from '@/lib/projects/types'
import { resolveReadablePath } from './file-allow-list'

let base: string
let root: string
let outside: string
let project: LocalProject

/** Creates a link; returns false when the platform refuses (e.g. Windows without symlink rights). */
async function tryLink(target: string, linkPath: string, kind: 'file' | 'dir'): Promise<boolean> {
  try {
    await symlink(target, linkPath, kind === 'dir' ? 'junction' : 'file')
    return true
  } catch {
    return false
  }
}

beforeAll(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'od-allow-list-')))
  root = path.join(base, 'project')
  outside = path.join(base, 'outside')
  await mkdir(path.join(root, 'force-app', 'main'), { recursive: true })
  await mkdir(path.join(root, '.git'), { recursive: true })
  await mkdir(outside, { recursive: true })
  await writeFile(path.join(root, 'sfdx-project.json'), '{}')
  await writeFile(path.join(root, 'force-app', 'main', 'A.cls'), 'class A {}')
  await writeFile(path.join(root, '.git', 'config'), '[core]')
  await writeFile(path.join(root, '.env'), 'SECRET=1')
  await writeFile(path.join(root, '.env.local'), 'SECRET=2')
  await writeFile(path.join(root, 'force-app', '.envrc'), 'SECRET=3')
  await writeFile(path.join(root, 'environment.txt'), 'ok')
  await writeFile(path.join(outside, 'secret.txt'), 'outside')
  project = {
    id: 'p1',
    mode: 'cli',
    label: 'Test',
    root,
    defaultPackageDir: 'force-app',
    versionControl: false,
    createdAt: new Date(0).toISOString(),
  } as LocalProject
})

afterAll(async () => {
  await rm(base, { recursive: true, force: true })
})

describe('resolveReadablePath', () => {
  it('allows a regular file inside the project', async () => {
    const decision = await resolveReadablePath(project, 'force-app/main/A.cls')
    expect(decision).toEqual({ ok: true, absolutePath: path.join(root, 'force-app', 'main', 'A.cls') })
  })

  it('allows names that only contain "env" or ".git" as a substring', async () => {
    expect((await resolveReadablePath(project, 'environment.txt')).ok).toBe(true)
    await writeFile(path.join(root, 'x.gitignore'), '')
    expect((await resolveReadablePath(project, 'x.gitignore')).ok).toBe(true)
  })

  it('refuses paths that escape the Project_Root', async () => {
    for (const rel of ['../outside/secret.txt', path.join(outside, 'secret.txt'), '..']) {
      expect(await resolveReadablePath(project, rel)).toEqual({ ok: false, reason: 'path_not_allowed' })
    }
  })

  it('refuses any .git segment in any letter case', async () => {
    for (const rel of ['.git/config', '.GIT/config', '.Git', 'force-app/.git/HEAD', 'force-app\\.gIt\\x']) {
      expect(await resolveReadablePath(project, rel)).toEqual({ ok: false, reason: 'path_not_allowed' })
    }
  })

  it('refuses a final segment starting with .env', async () => {
    for (const rel of ['.env', '.env.local', 'force-app/.envrc', '.ENV', 'force-app/main/.env.missing']) {
      expect(await resolveReadablePath(project, rel)).toEqual({ ok: false, reason: 'path_not_allowed' })
    }
  })

  it('allows a folder named .env-something when it is not the final segment', async () => {
    await mkdir(path.join(root, '.envdir'), { recursive: true })
    await writeFile(path.join(root, '.envdir', 'ok.txt'), 'ok')
    expect((await resolveReadablePath(project, '.envdir/ok.txt')).ok).toBe(true)
  })

  it('returns not_found for a missing file that passes the allow-list', async () => {
    expect(await resolveReadablePath(project, 'force-app/missing.cls')).toEqual({ ok: false, reason: 'not_found' })
  })

  it('returns path_not_allowed, not not_found, for a missing protected or outside path', async () => {
    expect(await resolveReadablePath(project, '.git/missing')).toEqual({ ok: false, reason: 'path_not_allowed' })
    expect(await resolveReadablePath(project, '../nope.txt')).toEqual({ ok: false, reason: 'path_not_allowed' })
  })

  it('uses an injected realpath for the real-path checks', async () => {
    // A fake realpath that maps the readme onto .env inside the project.
    const fakeRealpath = async (p: string) =>
      p === path.join(root, 'sfdx-project.json') ? path.join(root, '.env') : realpath(p)
    expect(await resolveReadablePath(project, 'sfdx-project.json', { realpath: fakeRealpath })).toEqual({
      ok: false,
      reason: 'path_not_allowed',
    })
  })
})

describe('resolveReadablePath with links', () => {
  it('refuses a file link pointing at .env', async (ctx) => {
    if (!(await tryLink(path.join(root, '.env'), path.join(root, 'readme.txt'), 'file'))) return ctx.skip()
    expect(await resolveReadablePath(project, 'readme.txt')).toEqual({ ok: false, reason: 'path_not_allowed' })
  })

  it('refuses a folder link pointing at .git, even for a missing file under it', async (ctx) => {
    if (!(await tryLink(path.join(root, '.git'), path.join(root, 'docs'), 'dir'))) return ctx.skip()
    expect(await resolveReadablePath(project, 'docs/config')).toEqual({ ok: false, reason: 'path_not_allowed' })
    expect(await resolveReadablePath(project, 'docs/missing')).toEqual({ ok: false, reason: 'path_not_allowed' })
  })

  it('refuses a folder link pointing outside the Project_Root', async (ctx) => {
    if (!(await tryLink(outside, path.join(root, 'escape'), 'dir'))) return ctx.skip()
    expect(await resolveReadablePath(project, 'escape/secret.txt')).toEqual({ ok: false, reason: 'path_not_allowed' })
  })

  it('allows a folder link to an allowed folder inside the project', async (ctx) => {
    if (!(await tryLink(path.join(root, 'force-app', 'main'), path.join(root, 'mainlink'), 'dir'))) return ctx.skip()
    expect(await resolveReadablePath(project, 'mainlink/A.cls')).toEqual({
      ok: true,
      absolutePath: path.join(root, 'mainlink', 'A.cls'),
    })
  })
})
