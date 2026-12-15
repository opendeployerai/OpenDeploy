/**
 * Feature: bulk-data-migration, Property 20: Workspace containment.
 *
 * **Validates: Requirements 13.6, 15.17**
 *
 * For all generated path segments (including `..`, absolute paths, drive
 * letters, and symbolic links created in a temporary folder),
 * `assertInWorkspace` accepts a path if and only if its resolved real path is
 * inside the given run or comparison folder under its root. Workspace names
 * that do not match the UUID pattern are refused.
 *
 * The oracle resolves links with `fs.realpath` one segment at a time, so it
 * does not share the implementation's `lstat`/`readlink` walk. Links are
 * directory junctions on Windows (no privilege needed) and symlinks elsewhere.
 * Where a link cannot be created, its segment is left out and the path-only
 * cases still run.
 */
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  assertInWorkspace,
  comparisonWorkspace,
  migrationWorkspace,
  type Workspace,
  WorkspacePathError,
  workspacePath,
} from './workspace'

const RUNS = { numRuns: 200 }
const win = process.platform === 'win32'

const RUN_ID = '0f8fad5b-d9cb-469f-a165-70867728950e'
const SIBLING_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7'
const CMP_ID = '3b241101-e2bb-4255-8caf-4136c566a962'
const LINKED_ID = '9a7b330a-a736-41e5-9c62-1f6d1a1e2a0b'
const FRESH_ID = 'c56a4180-65aa-42ec-a945-5fd21dec0538'
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

let dataDir: string
let linkNames: string[] = []
let workspaces: Workspace[] = []

async function tryLink(target: string, link: string): Promise<boolean> {
  try {
    await symlink(target, link, win ? 'junction' : 'dir')
    return true
  } catch {
    return false
  }
}

beforeAll(async () => {
  dataDir = await realpath(await mkdtemp(path.join(tmpdir(), 'od-ws-prop-')))
  const run = migrationWorkspace(RUN_ID, dataDir)
  const sibling = migrationWorkspace(SIBLING_ID, dataDir)
  const cmp = comparisonWorkspace(CMP_ID, dataDir)
  const linked = migrationWorkspace(LINKED_ID, dataDir)
  const fresh = migrationWorkspace(FRESH_ID, dataDir)
  const outside = path.join(dataDir, 'outside')

  for (const dir of [path.join(run.dir, 'sub'), sibling.dir, path.join(cmp.dir, 'sub'), outside]) {
    await mkdir(dir, { recursive: true })
  }
  await writeFile(path.join(run.dir, 'sub', 'file.txt'), 'x')
  await writeFile(path.join(cmp.dir, 'sub', 'file.txt'), 'x')
  await writeFile(path.join(outside, 'secret.txt'), 'x')

  const links: [string, string][] = [
    ['in-link', path.join(run.dir, 'sub')],
    ['out-link', outside],
    ['sib-link', sibling.dir],
    ['up-link', run.root],
    ['cmp-link', cmp.dir],
  ]
  const made = new Set<string>()
  for (const ws of [run, cmp]) {
    for (const [name, target] of links) {
      if (await tryLink(target, path.join(ws.dir, name))) made.add(name)
    }
  }
  linkNames = [...made]
  workspaces = [run, cmp, fresh]
  // A workspace folder that is itself a link to a folder outside the root.
  if (await tryLink(outside, linked.dir)) workspaces.push(linked)
})

afterAll(async () => {
  if (dataDir) await rm(dataDir, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// Oracle

const splitSegments = (p: string): string[] => p.split(win ? /[\\/]+/ : /\/+/).filter((s) => s !== '')

/**
 * Real path of `input` taken from `base`. Existing segments go through
 * `fs.realpath`; segments that do not exist are appended as given and `..`
 * goes to the parent of the path resolved so far. Windows normalizes `..`
 * before touching the file system, so the path is resolved first there.
 */
async function oracleRealPath(base: string, input: string): Promise<string> {
  const raw = win ? path.resolve(base, input) : path.isAbsolute(input) ? input : `${base}/${input}`
  let current = path.parse(raw).root
  for (const segment of splitSegments(raw.slice(current.length))) {
    if (segment === '.') continue
    if (segment === '..') {
      current = path.dirname(current)
      continue
    }
    const next = path.join(current, segment)
    try {
      current = await realpath(next)
    } catch {
      current = next
    }
  }
  return current
}

function inside(parent: string, child: string, allowEqual: boolean): boolean {
  const rel = path.relative(parent, child)
  if (rel === '') return allowEqual
  return !path.isAbsolute(rel) && rel.split(path.sep)[0] !== '..'
}

/** The expected real path, or `null` when the path must be refused. */
async function expected(ws: Workspace, input: string): Promise<string | null> {
  if (input === '' || input.includes('\0')) return null
  if (win && !path.isAbsolute(input) && path.parse(input).root !== '') return null // drive-relative `C:x`
  const root = await oracleRealPath(ws.root, ws.root)
  const dir = await oracleRealPath(root, ws.id)
  if (!inside(root, dir, false)) return null
  const resolved = await oracleRealPath(dir, input)
  return inside(dir, resolved, true) ? resolved : null
}

async function actual(run: () => Promise<string>): Promise<string | WorkspacePathError> {
  try {
    return await run()
  } catch (error) {
    if (error instanceof WorkspacePathError) return error
    throw error
  }
}

// ---------------------------------------------------------------------------
// Generators

const fixedSegment = (): fc.Arbitrary<string> =>
  fc.constantFrom(
    '.', '..', 'sub', 'file.txt', 'missing', 'outside', 'secret.txt', 'migrations', 'comparisons',
    RUN_ID, SIBLING_ID, CMP_ID, LINKED_ID, FRESH_ID,
    ...(linkNames.length > 0 ? linkNames : ['sub']),
  )
const segment = (): fc.Arbitrary<string> =>
  fc.oneof({ weight: 4, arbitrary: fixedSegment() }, { weight: 1, arbitrary: fc.stringMatching(/^[a-z0-9_-]{1,8}$/) })
const separator = win ? fc.constantFrom('/', '\\', '\\\\') : fc.constantFrom('/', '//')

type Prefix = 'relative' | 'workspace' | 'dataDir' | 'fsRoot' | 'otherDrive' | 'driveRelative' | 'rootRelative'
const prefixKind = fc.constantFrom<Prefix>(
  'relative', 'workspace', 'dataDir', 'fsRoot',
  ...(win ? (['otherDrive', 'driveRelative', 'rootRelative'] as Prefix[]) : []),
)

function prefixFor(kind: Prefix, ws: Workspace): string {
  switch (kind) {
    case 'relative': return ''
    case 'workspace': return ws.dir + path.sep
    case 'dataDir': return dataDir + path.sep
    case 'fsRoot': return path.parse(dataDir).root
    case 'otherDrive': return path.parse(dataDir).root.toUpperCase().startsWith('Z') ? 'Y:\\' : 'Z:\\'
    case 'driveRelative': return path.parse(dataDir).root.slice(0, 2)
    case 'rootRelative': return '\\'
  }
}

/** Built after `beforeAll`, so the link segments that were created are known. */
const pathCase = () =>
  fc.record({
    wsIndex: fc.nat(),
    prefix: prefixKind,
    segments: fc.array(segment(), { minLength: 1, maxLength: 6 }),
    seps: fc.array(separator, { minLength: 6, maxLength: 6 }),
    // A NUL byte in about one case in ten.
    nul: fc.oneof({ weight: 9, arbitrary: fc.constant(null) }, { weight: 1, arbitrary: fc.nat({ max: 200 }) }),
  })

// ---------------------------------------------------------------------------

describe('Property 20: Workspace containment', () => {
  it('accepts a path if and only if its real path is inside the workspace folder', async () => {
    await fc.assert(
      fc.asyncProperty(pathCase(), async (c) => {
        const ws = workspaces[c.wsIndex % workspaces.length]
        let input = prefixFor(c.prefix, ws) + c.segments.map((s, i) => (i === 0 ? s : c.seps[i] + s)).join('')
        if (c.nul !== null) {
          const at = c.nul % (input.length + 1)
          input = `${input.slice(0, at)}\0${input.slice(at)}`
        }
        const want = await expected(ws, input)
        const got = await actual(() => assertInWorkspace(ws, input))
        if (want === null) {
          expect(got, `expected refusal for ${JSON.stringify(input)} in ${ws.id}`).toBeInstanceOf(WorkspacePathError)
        } else {
          expect(typeof got, `expected acceptance for ${JSON.stringify(input)} in ${ws.id}`).toBe('string')
          expect(path.relative(want, got as string)).toBe('')
        }
      }),
      RUNS,
    )
  })

  it('workspacePath agrees with assertInWorkspace on the joined path', async () => {
    await fc.assert(
      fc.asyncProperty(fc.nat(), fc.array(segment(), { minLength: 1, maxLength: 5 }), async (i, parts) => {
        const ws = workspaces[i % workspaces.length]
        const want = await expected(ws, path.join(ws.dir, ...parts))
        const got = await actual(() => workspacePath(ws, ...parts))
        if (want === null) expect(got).toBeInstanceOf(WorkspacePathError)
        else expect(path.relative(want, got as string)).toBe('')
      }),
      RUNS,
    )
  })

  it('refuses workspace names that are not UUIDs and accepts UUIDs', async () => {
    const badName = fc
      .oneof(
        fc.string({ maxLength: 40 }),
        fc.constantFrom('..', '.', '', `${RUN_ID}/..`, `..\\${RUN_ID}`, `${RUN_ID} `, `${RUN_ID}\0`, RUN_ID.slice(1)),
        fc.uuid().map((u) => `${u}x`),
        fc.uuid().map((u) => `../${u}`),
      )
      .filter((s) => !UUID_PATTERN.test(s))
    await fc.assert(
      fc.asyncProperty(badName, fc.uuid(), async (bad, good) => {
        expect(() => migrationWorkspace(bad, dataDir)).toThrow(WorkspacePathError)
        expect(() => comparisonWorkspace(bad, dataDir)).toThrow(WorkspacePathError)
        // A hand-built Workspace with a bad name is refused too.
        const base = migrationWorkspace(RUN_ID, dataDir)
        const forged: Workspace = { ...base, id: bad, dir: path.join(base.root, bad) }
        expect(await actual(() => assertInWorkspace(forged, 'file.txt'))).toBeInstanceOf(WorkspacePathError)

        expect(migrationWorkspace(good, dataDir).dir).toBe(path.join(dataDir, 'migrations', good))
        expect(comparisonWorkspace(good, dataDir).dir).toBe(path.join(dataDir, 'comparisons', good))
      }),
      RUNS,
    )
  })
})
