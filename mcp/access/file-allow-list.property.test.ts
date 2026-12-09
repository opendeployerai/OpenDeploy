import fc from 'fast-check'
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { LocalProject } from '@/lib/projects/types'
import { resolveReadablePath, type PathDecision } from './file-allow-list'
// Feature: mcp-server, Property 11
// File reads are confined to the Project_Root and exclude `.git` and `.env*`.
// **Validates: Requirements 9.8, 9.9**
//
// Links are simulated with an injected `realpath` so the test runs on Windows
// without symlink rights: certain plain folders and files in a temp tree are
// treated as links whose real path is somewhere else. The oracle below models
// the property from the design directly (lexical path, then simulated real
// path, then existence) rather than reusing the implementation's helpers.

const RUNS = { numRuns: 300 }

let base: string
let root: string
let outside: string
let project: LocalProject
/** Simulated links: lexical absolute path -> absolute target. */
let links: Array<[string, string]>
/** A folder whose real path cannot be resolved (EACCES). */
let locked: string

beforeAll(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'od-allow-list-pbt-')))
  root = path.join(base, 'project')
  outside = path.join(base, 'outside')
  locked = path.join(root, 'locked')
  const dirs = [
    'force-app/main',
    '.git/objects',
    '.envdir',
    'mainlink',
    'gitlink',
    'escape',
    'up',
    'locked',
  ]
  for (const d of dirs) await mkdir(path.join(root, d), { recursive: true })
  await mkdir(outside, { recursive: true })
  const files = [
    'sfdx-project.json',
    'environment.txt',
    'x.gitignore',
    '.env',
    '.env.local',
    'readme.txt',
    'force-app/A.cls',
    'force-app/.envrc',
    'force-app/main/A.cls',
    '.git/config',
    '.envdir/ok.txt',
    'mainlink/A.cls',
    'gitlink/config',
    'escape/secret.txt',
    'up/outside',
    'locked/A.cls',
  ]
  for (const f of files) await writeFile(path.join(root, f), 'x')
  await writeFile(path.join(outside, 'secret.txt'), 'x')
  links = [
    [path.join(root, 'readme.txt'), path.join(root, '.env')],
    [path.join(root, 'mainlink'), path.join(root, 'force-app', 'main')],
    [path.join(root, 'gitlink'), path.join(root, '.git')],
    [path.join(root, 'escape'), outside],
    [path.join(root, 'up'), base],
  ]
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

function within(parent: string, child: string): boolean {
  return child === parent || child.startsWith(parent + path.sep)
}

/** Replaces a simulated link prefix with its target. */
function remap(p: string): string {
  for (const [link, target] of links) {
    if (within(link, p)) return target + p.slice(link.length)
  }
  return p
}

/** Injected realpath: the real file system decides existence; links are simulated. */
async function fakeRealpath(p: string): Promise<string> {
  if (within(locked, p)) {
    throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
  }
  return remap(await realpath(p))
}

function protectedRel(rel: string): boolean {
  const segs = rel.split(/[\\/]+/).filter((s) => s !== '' && s !== '.')
  if (segs.some((s) => s.toLowerCase() === '.git')) return true
  const last = segs[segs.length - 1]
  return last !== undefined && last.toLowerCase().startsWith('.env')
}

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p)
    return true
  } catch {
    return false
  }
}

/** Expected decision, derived from Property 11's statement. */
async function oracle(rel: string): Promise<PathDecision> {
  const NA: PathDecision = { ok: false, reason: 'path_not_allowed' }
  const lexical = path.resolve(root, rel)
  if (!within(root, lexical)) return NA
  if (protectedRel(path.relative(root, lexical))) return NA
  if (within(locked, lexical)) return NA
  // On Windows the real path carries the on-disk letter case; the base is
  // already canonical and generated non-protected names match on-disk case.
  const real = remap(lexical)
  if (!within(root, real)) return NA
  if (protectedRel(path.relative(root, real))) return NA
  if (!(await exists(lexical))) return { ok: false, reason: 'not_found' }
  return { ok: true, absolutePath: lexical }
}

/** Mixed-case variant of a name, e.g. `.GiT`. */
const mixedCase = (name: string): fc.Arbitrary<string> =>
  fc
    .array(fc.boolean(), { minLength: name.length, maxLength: name.length })
    .map((flags) => [...name].map((c, i) => (flags[i] ? c.toUpperCase() : c)).join(''))

const segmentArb: fc.Arbitrary<string> = fc.oneof(
  { weight: 6, arbitrary: fc.constantFrom(
    'force-app', 'main', 'A.cls', 'sfdx-project.json', 'environment.txt', 'x.gitignore',
    'readme.txt', 'mainlink', 'gitlink', 'escape', 'up', 'outside', 'secret.txt',
    'config', 'objects', 'ok.txt', '.envdir', 'locked', 'missing.cls', 'project',
  ) },
  { weight: 2, arbitrary: fc.constantFrom('..', '.') },
  { weight: 2, arbitrary: mixedCase('.git') },
  { weight: 2, arbitrary: fc.tuple(mixedCase('.env'), fc.constantFrom('', '.local', 'rc', '.missing')).map(([a, b]) => a + b) },
)

const sepArb = process.platform === 'win32' ? fc.constantFrom('/', '\\') : fc.constant('/')

const relPathArb: fc.Arbitrary<string> = fc.oneof(
  { weight: 10, arbitrary: fc
    .tuple(fc.array(segmentArb, { minLength: 0, maxLength: 5 }), sepArb)
    .map(([segs, sep]) => segs.join(sep)) },
  // Absolute paths, inside and outside the Project_Root.
  { weight: 1, arbitrary: fc
    .tuple(fc.constantFrom('root', 'outside', 'base'), fc.array(segmentArb, { maxLength: 3 }))
    .map(([where, segs]) => path.join(where === 'root' ? root : where === 'outside' ? outside : base, ...segs)) },
)

describe('Property 11: file reads are confined to the Project_Root and exclude .git and .env*', () => {
  it('matches the allow-list oracle for any requested path', async () => {
    await fc.assert(
      fc.asyncProperty(relPathArb, async (rel) => {
        const actual = await resolveReadablePath(project, rel, { realpath: fakeRealpath })
        expect(actual).toEqual(await oracle(rel))
      }),
      RUNS,
    )
  })

  it('never allows a path whose real location is outside the root or protected', async () => {
    await fc.assert(
      fc.asyncProperty(relPathArb, async (rel) => {
        const actual = await resolveReadablePath(project, rel, { realpath: fakeRealpath })
        if (!actual.ok) return
        const real = await fakeRealpath(actual.absolutePath)
        expect(within(root, real)).toBe(true)
        expect(protectedRel(path.relative(root, real))).toBe(false)
        expect(protectedRel(path.relative(root, actual.absolutePath))).toBe(false)
      }),
      RUNS,
    )
  })
})
