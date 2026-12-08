// Feature: local-projects-and-version-control, Property 1: Project paths never escape the Project_Root
// For all roots and relative inputs (`..` segments, absolute paths, drive letters,
// mixed separators, unicode), resolveProjectPath either throws ProjectPathError or
// returns a path inside the root. `''` and `.` address the root itself, so an empty
// path.relative(root, result) is allowed.
// **Validates: Requirements 2.2**
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ProjectPathError, resolveProjectPath } from './path'

const DIR_LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir'

let tmp: string
let root: string
let outside: string

beforeAll(async () => {
  tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'od-path-prop-')))
  root = path.join(tmp, 'project')
  outside = path.join(tmp, 'outside')
  await mkdir(path.join(root, 'force-app', 'main'), { recursive: true })
  await mkdir(outside, { recursive: true })
  await writeFile(path.join(outside, 'secret.txt'), 'secret')
  // A directory link inside the project that points outside it.
  await symlink(outside, path.join(root, 'escape'), DIR_LINK_TYPE)
  // A directory link that stays inside the project.
  await symlink(path.join(root, 'force-app'), path.join(root, 'alias'), DIR_LINK_TYPE)
})

afterAll(async () => {
  await rm(tmp, { recursive: true, force: true })
})

/** Roots: the real temp project, a not-yet-existing folder, and relative forms. */
const rootArb = fc.constantFrom<() => string>(
  () => root,
  () => path.join(tmp, 'not-created-yet'),
  () => `${root}${path.sep}force-app${path.sep}..`,
  () => 'relative-project',
  () => './nested/../relative-project',
)

/** Segments an attacker might put in a relative input. */
const segmentArb = fc.oneof(
  fc.constantFrom(
    '..',
    '.',
    '',
    'force-app',
    'main',
    'escape',
    'alias',
    'secret.txt',
    'outside',
    'project',
    'project-other',
    '..hidden',
    'C:',
    'D:',
    '~',
    '%2e%2e',
    '\u2025',
    '\uff0e\uff0e',
    '\u00e9\u0301',
    ' ',
  ),
  fc.string({ maxLength: 6 }),
  fc.string({ unit: 'grapheme', maxLength: 3 }),
)

const separatorArb = fc.constantFrom('/', '\\')

/** Joins segments with mixed separators and an optional absolute or drive-letter prefix. */
const relArb = fc.oneof(
  fc
    .tuple(
      fc.constantFrom('', '', '/', '\\', 'C:', 'C:\\', 'D:/', '\\\\server\\share\\', '//'),
      fc.array(fc.tuple(segmentArb, separatorArb), { maxLength: 6 }),
    )
    .map(([prefix, parts]) => prefix + parts.map(([segment, sep]) => segment + sep).join('')),
  fc
    .array(fc.tuple(segmentArb, separatorArb), { minLength: 1, maxLength: 6 })
    .map((parts) => parts.map(([segment, sep], i) => (i === 0 ? segment : sep + segment)).join('')),
  fc.constantFrom(
    () => outside,
    () => path.join(outside, 'secret.txt'),
    () => path.join(root, 'force-app'),
    () => `${root}-other${path.sep}x`,
    () => path.parse(root).root,
  ).map((make) => make()),
)

/** Safe relative inputs: plain names joined by mixed separators, no traversal or links. */
const safeRelArb = fc
  .array(
    fc.tuple(
      fc.stringMatching(/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,7}$/).filter((s) => s !== '..' && !/^(escape|alias)$/i.test(s)),
      separatorArb,
    ),
    { minLength: 1, maxLength: 5 },
  )
  .map((parts) => parts.map(([segment, sep], i) => (i === 0 ? segment : sep + segment)).join(''))

function expectInside(rootInput: string, result: string): void {
  const relative = path.relative(path.resolve(rootInput), result)
  expect(path.isAbsolute(relative)).toBe(false)
  expect(relative === '..' || relative.startsWith(`..${path.sep}`)).toBe(false)
}

describe('Property 1: project paths never escape the Project_Root', () => {
  it('throws ProjectPathError or returns a path inside the root', async () => {
    await fc.assert(
      fc.asyncProperty(rootArb, relArb, async (makeRoot, rel) => {
        const rootInput = makeRoot()
        let result: string
        try {
          result = await resolveProjectPath(rootInput, rel)
        } catch (error) {
          expect(error).toBeInstanceOf(ProjectPathError)
          return
        }
        expectInside(rootInput, result)
      }),
      { numRuns: 500 },
    )
  })

  it('accepts plain relative paths and keeps them inside the root', async () => {
    await fc.assert(
      fc.asyncProperty(rootArb, safeRelArb, async (makeRoot, rel) => {
        const rootInput = makeRoot()
        const result = await resolveProjectPath(rootInput, rel)
        expectInside(rootInput, result)
        expect(path.relative(path.resolve(rootInput), result)).not.toBe('')
      }),
      { numRuns: 100 },
    )
  })
})
