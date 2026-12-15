// Feature: pipeline-project-ux-and-org-tracking, Property 11: File path containment
// For all generated relative paths (`..`, absolute paths, drive letters, encoded separators,
// and links to folders outside the Package_Directories of a temporary project), `listDir` and
// `readFileView` accept a path if and only if its real path is inside a Package_Directory.
// Rejected paths read nothing: they fail with a FilesError (`outside_package` or `not_found`).
// **Validates: Requirements 5.9**
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { FilesError, listDir, readFileView } from './files'
import type { LocalProject } from './types'

const DIR_LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir'

let tmp: string
let root: string
let outside: string
let packageReals: string[]
let project: LocalProject
/** Names of the links that could be created on this host. */
const links = new Set<string>()

async function put(abs: string, content: string): Promise<void> {
  await mkdir(path.dirname(abs), { recursive: true })
  await writeFile(abs, content)
}

async function tryLink(target: string, at: string, type: 'dir' | 'file' | 'junction'): Promise<void> {
  try {
    await symlink(target, at, type)
    links.add(path.basename(at))
  } catch (error) {
    // File symlinks need Developer Mode or admin rights on Windows; the property still holds
    // without them, it just covers fewer link cases.
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'EPERM' && code !== 'EACCES' && code !== 'ENOTSUP') throw error
  }
}

beforeAll(async () => {
  tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'od-files-contain-')))
  root = path.join(tmp, 'proj')
  outside = path.join(tmp, 'outside')
  await put(path.join(outside, 'secret.txt'), 'outside secret')
  await put(path.join(outside, 'sub', 'x.cls'), 'public class X {}')
  await put(
    path.join(root, 'sfdx-project.json'),
    JSON.stringify({ packageDirectories: [{ path: 'force-app', default: true }, { path: 'extra' }] }),
  )
  await put(path.join(root, 'secret.txt'), 'root secret')
  await put(path.join(root, 'notpkg', 'n.txt'), 'not in a package')
  await put(path.join(root, 'force-app', 'main', 'default', 'classes', 'A.cls'), 'public class A {}')
  await put(path.join(root, 'force-app', 'main', 'default', 'classes', 'A.cls-meta.xml'), '<meta/>')
  await put(path.join(root, 'extra', 'notes.md'), '# notes')
  // Links out of the packages: to a folder outside the project, to the project root, to a
  // non-package folder, and to a file outside. One link stays inside another package.
  await tryLink(outside, path.join(root, 'force-app', 'escape'), DIR_LINK_TYPE)
  await tryLink(root, path.join(root, 'force-app', 'toroot'), DIR_LINK_TYPE)
  await tryLink(path.join(root, 'notpkg'), path.join(root, 'force-app', 'tonotpkg'), DIR_LINK_TYPE)
  await tryLink(path.join(root, 'extra'), path.join(root, 'force-app', 'alias'), DIR_LINK_TYPE)
  await tryLink(path.join(outside, 'secret.txt'), path.join(root, 'force-app', 'link.txt'), 'file')
  packageReals = [await realpath(path.join(root, 'force-app')), await realpath(path.join(root, 'extra'))]
  project = {
    id: 'p1',
    mode: 'cli',
    label: 'P',
    root,
    defaultPackageDir: 'force-app',
    versionControl: false,
    createdAt: '2026-01-01T00:00:00.000Z',
  }
})

afterAll(async () => {
  await rm(tmp, { recursive: true, force: true })
})

function isWithin(base: string, target: string): boolean {
  const relative = path.relative(base, target)
  if (relative === '') return true
  return !(relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
}

type Expected = { accept: true; real: string; kind: 'dir' | 'file' } | { accept: false; codes: string[] }

/**
 * The oracle: a path is accepted iff it resolves inside the Project_Root and its real path lies
 * inside the real path of a Package_Directory. The lexical check runs first so UNC or other-drive
 * paths are never touched on disk.
 */
async function expected(rel: string): Promise<Expected> {
  if (rel.includes('\0')) return { accept: false, codes: ['outside_package'] }
  const lexical = path.resolve(root, rel)
  if (!isWithin(root, lexical)) return { accept: false, codes: ['outside_package'] }
  let real: string
  try {
    real = await realpath(lexical)
  } catch {
    // Missing, or a name the file system refuses: either way there is nothing to read.
    return { accept: false, codes: ['not_found', 'outside_package'] }
  }
  if (!packageReals.some((p) => isWithin(p, real))) return { accept: false, codes: ['outside_package'] }
  const info = await stat(real)
  return { accept: true, real, kind: info.isDirectory() ? 'dir' : 'file' }
}

async function outcome(run: () => Promise<unknown>): Promise<{ ok: true; value: unknown } | { ok: false; error: unknown }> {
  try {
    return { ok: true, value: await run() }
  } catch (error) {
    return { ok: false, error }
  }
}

function expectRejected(result: Awaited<ReturnType<typeof outcome>>, codes: string[], rel: string): void {
  expect(result.ok, `expected rejection of ${JSON.stringify(rel)}`).toBe(false)
  if (result.ok) return
  expect(result.error, `error for ${JSON.stringify(rel)}`).toBeInstanceOf(FilesError)
  expect(codes, `code for ${JSON.stringify(rel)}`).toContain((result.error as FilesError).code)
}

/** True for the inputs `listDir` treats as "list the Package_Directories". */
const isListRoot = (rel: string): boolean => rel === '' || rel === '.' || rel === '/'

async function checkPath(rel: string): Promise<void> {
  const want = await expected(rel)
  const list = await outcome(() => listDir(project, rel))
  const view = await outcome(() => readFileView(project, rel))

  if (isListRoot(rel)) {
    expect(list.ok).toBe(true)
    const names = (list.ok ? (list.value as { path: string }[]) : []).map((e) => e.path).sort()
    expect(names).toEqual(['extra', 'force-app'])
  }

  if (!want.accept) {
    if (!isListRoot(rel)) expectRejected(list, want.codes, rel)
    expectRejected(view, want.codes, rel)
    return
  }

  if (want.kind === 'file') {
    expect(view.ok, `expected readFileView to accept ${JSON.stringify(rel)}`).toBe(true)
    if (view.ok) expect((view.value as { text?: string }).text).toBe(await readFile(want.real, 'utf8'))
    if (!isListRoot(rel)) expectRejected(list, ['not_a_directory'], rel)
    return
  }

  expectRejected(view, ['not_a_file'], rel)
  if (isListRoot(rel)) return
  expect(list.ok, `expected listDir to accept ${JSON.stringify(rel)}`).toBe(true)
  // Every listed entry (other than a deleted-file mark) is itself inside a package.
  for (const entry of list.ok ? (list.value as { path: string; changeKind?: string }[]) : []) {
    const entryReal = await realpath(path.join(root, ...entry.path.split('/')))
    expect(packageReals.some((p) => isWithin(p, entryReal)), `entry ${entry.path}`).toBe(true)
  }
}

const segmentArb = fc.oneof(
  { weight: 6, arbitrary: fc.constantFrom(
    '..',
    '.',
    '',
    'force-app',
    'FORCE-APP',
    'main',
    'default',
    'classes',
    'A.cls',
    'A.cls-meta.xml',
    'extra',
    'notes.md',
    'escape',
    'toroot',
    'tonotpkg',
    'alias',
    'link.txt',
    'secret.txt',
    'notpkg',
    'n.txt',
    'proj',
    'outside',
    'sub',
    'x.cls',
    'sfdx-project.json',
    '%2e%2e',
    '%2f',
    '..%2f..',
    '..%5c..',
    'C:',
    '~',
    ' ',
  ) },
  { weight: 1, arbitrary: fc.string({ maxLength: 4 }) },
)

const separatorArb = fc.constantFrom('/', '\\')

const joined = (parts: [string, string][]): string =>
  parts.map(([segment, sep], i) => (i === 0 ? segment : sep + segment)).join('')

/** Arbitrary inputs: traversal, mixed separators, absolute and drive-letter prefixes. */
const relArb = fc.oneof(
  fc
    .tuple(
      fc.constantFrom('', '', '', '/', '\\', 'C:', 'C:\\', 'D:/', '\\\\server\\share\\', '//'),
      fc.array(fc.tuple(segmentArb, separatorArb), { maxLength: 7 }),
    )
    .map(([prefix, parts]) => prefix + joined(parts)),
  fc
    .tuple(
      fc.constantFrom(
        () => root,
        () => path.join(root, 'force-app'),
        () => path.join(root, 'extra'),
        () => outside,
        () => tmp,
        () => `${root}-other`,
      ),
      fc.array(fc.tuple(segmentArb, separatorArb), { maxLength: 5 }),
    )
    .map(([base, parts]) => base() + (parts.length ? path.sep + joined(parts) : '')),
  fc.constantFrom('', '.', '/', 'force-app\0/A.cls', 'force-app/main/default/classes/A.cls\0'),
)

/** Paths that are inside a package, written with noise: `./`, `x/..`, and mixed separators. */
const insideTargets = [
  'force-app',
  'force-app/main',
  'force-app/main/default/classes',
  'force-app/main/default/classes/A.cls',
  'force-app/main/default/classes/A.cls-meta.xml',
  'extra',
  'extra/notes.md',
  'force-app/alias/notes.md',
  'force-app/toroot/extra/notes.md',
  'force-app/toroot/force-app/main/default/classes/A.cls',
]

// A backslash separates path segments only on Windows. On POSIX it is a legal file name character,
// so the path with backslashes names one missing entry and must not be expected to resolve.
// The mixed-separator inputs stay covered on every host by the oracle based property above.
const insideSeparatorArb = process.platform === 'win32' ? separatorArb : fc.constant('/')
const insideArb = fc
  .tuple(
    fc.constantFrom(...insideTargets),
    fc.array(fc.constantFrom('./', 'main/../', 'zz/../'), { maxLength: 2 }),
    insideSeparatorArb,
    fc.boolean(),
  )
  .filter(([target]) => {
    const first = target.split('/')[1]
    return !first || !['alias', 'toroot'].includes(first) || links.has(first)
  })
  .map(([target, noise, sep, absolute]) => {
    const [head, ...rest] = target.split('/')
    const rel = [head, ...noise.map((n) => n.slice(0, -1)).flatMap((n) => n.split('/')), ...rest].join(sep)
    return absolute ? path.join(root, rel) : rel
  })

describe('Property 11: file path containment', () => {
  it('accepts a path iff its real path is inside a Package_Directory', async () => {
    await fc.assert(fc.asyncProperty(relArb, checkPath), { numRuns: 300 })
  })

  it('accepts paths inside a package however they are written', async () => {
    await fc.assert(
      fc.asyncProperty(insideArb, async (rel) => {
        expect((await expected(rel)).accept).toBe(true)
        await checkPath(rel)
      }),
      { numRuns: 100 },
    )
  })

  it('rejects every link that leaves the packages', async (ctx) => {
    const escaping = ['escape', 'toroot', 'tonotpkg', 'link.txt'].filter((name) => links.has(name))
    if (escaping.length === 0) ctx.skip()
    for (const rel of [
      'force-app/escape',
      'force-app/escape/secret.txt',
      'force-app/escape/sub/x.cls',
      'force-app/toroot',
      'force-app/toroot/secret.txt',
      'force-app/toroot/sfdx-project.json',
      'force-app/tonotpkg/n.txt',
      'force-app/link.txt',
    ]) {
      if (!links.has(rel.split('/')[1])) continue
      await checkPath(rel)
      expect((await expected(rel)).accept).toBe(false)
    }
    // Escaping links are also left out of the folder listing.
    const names = (await listDir(project, 'force-app')).map((e) => e.name)
    for (const name of escaping) expect(names).not.toContain(name)
  })
})
