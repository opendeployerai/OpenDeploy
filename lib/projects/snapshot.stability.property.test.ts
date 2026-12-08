// Feature: local-projects-and-version-control, Property 5: A snapshot records every file with its hash, and is stable
// For all file trees over the package directories, buildSnapshot returns one FileHash
// per file present, each with the sha256 of that file's bytes, sorted by path; and
// building the snapshot again over an unchanged tree returns an equal snapshot.
// **Validates: Requirements 3.4**
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { PackageDirectory } from './sfdx-project'
import { buildSnapshot } from './snapshot'

let tmp: string

beforeAll(async () => {
  tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'od-snapshot-prop-')))
})

afterAll(async () => {
  await rm(tmp, { recursive: true, force: true })
})

/** Top-level directories: two package dirs, plus one that is never a package dir. */
const TOP_DIRS = ['force-app', 'pkg-b', 'other'] as const

/**
 * Lowercase segments prefixed with `f`, so names never collide case-insensitively
 * on Windows and never match reserved device names (CON, PRN, AUX, NUL, COMn, LPTn).
 */
const segmentArb = fc
  .stringMatching(/^[a-z0-9_-]{0,6}(\.[a-z]{1,4})?$/)
  .map((s) => `f${s}`)

const filePathArb = fc
  .tuple(fc.constantFrom(...TOP_DIRS), fc.array(segmentArb, { minLength: 1, maxLength: 3 }))
  .map(([top, segs]) => [top, ...segs].join('/'))

const fileArb = fc.record({ path: filePathArb, content: fc.uint8Array({ maxLength: 64 }) })

/** Unique paths, with no path that is also a directory prefix of another. */
const treeArb = fc
  .uniqueArray(fileArb, { selector: (f) => f.path, maxLength: 12 })
  .map((files) => files.filter((f) => !files.some((g) => g.path.startsWith(`${f.path}/`))))

/** Package dir spellings, including `./` prefixes, trailing slashes and a missing dir. */
const packageDirsArb = fc.uniqueArray(
  fc.constantFrom('force-app', './force-app/', 'pkg-b', 'pkg-b/', 'missing-dir'),
  { minLength: 1, maxLength: 3 },
)

function normalize(dir: string): string {
  return dir.split('/').filter((s) => s !== '' && s !== '.').join('/')
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

let caseNo = 0

describe('Property 5: buildSnapshot records every file with its hash, and is stable', () => {
  it('returns one sorted FileHash per package-dir file, and the same snapshot twice', async () => {
    await fc.assert(
      fc.asyncProperty(treeArb, packageDirsArb, async (files, dirs) => {
        const root = path.join(tmp, `case-${caseNo++}`)
        await mkdir(root, { recursive: true })
        try {
          for (const f of files) {
            const abs = path.join(root, ...f.path.split('/'))
            await mkdir(path.dirname(abs), { recursive: true })
            await writeFile(abs, f.content)
          }
          const packageDirs: PackageDirectory[] = dirs.map((p, i) => ({ path: p, default: i === 0 }))
          const pkgRoots = [...new Set(dirs.map(normalize))]

          const expected = files
            .filter((f) => pkgRoots.some((d) => f.path.startsWith(`${d}/`)))
            .map((f) => ({ path: f.path, sha256: sha256(f.content) }))
            .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))

          const first = await buildSnapshot(root, packageDirs)
          expect(first.files).toEqual(expected)

          const second = await buildSnapshot(root, packageDirs)
          expect(second).toEqual(first)
        } finally {
          await rm(root, { recursive: true, force: true })
        }
      }),
      { numRuns: 100 },
    )
  }, 120_000)
})
