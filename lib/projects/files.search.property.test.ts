import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { SEARCH_LIMIT, searchFiles } from './files'
import type { LocalProject } from './types'

/**
 * Property 9: File search.
 * For all generated file trees and queries, `searchFiles` returns at most 200 paths. Every returned
 * path is a file inside a Package_Directory whose name or relative path contains the query ignoring
 * case. When fewer than 200 files match, it returns all of them.
 *
 * **Validates: Requirements 5.3**
 */

type GenFile = { top: 'force-app' | 'extra' | 'outside'; dirs: string[]; name: string }

const relOf = (f: GenFile): string => [f.top, ...f.dirs, f.name].join('/')

/** Files under a Package_Directory, outside `node_modules` and dot-folders. */
const searchable = (f: GenFile): boolean =>
  f.top !== 'outside' && f.dirs.every((d) => d !== 'node_modules' && !d.startsWith('.'))

// Directory names start with `d`, `n` or `.h`; file names with `f` or `.f`, so a file never
// shares a path with a folder. All names are lowercase so case-insensitive file systems agree.
const dirArb = fc.constantFrom('da', 'db', 'dab', 'node_modules', '.hidden')
const fileArb = fc
  .tuple(
    fc.boolean(),
    fc.array(fc.constantFrom('a', 'b', 'c', 'x'), { minLength: 1, maxLength: 4 }),
    fc.constantFrom('', '.cls', '.js', '.cls-meta.xml', '.md'),
  )
  .map(([dot, chars, ext]) => `${dot ? '.' : ''}f${chars.join('')}${ext}`)

const fileEntryArb: fc.Arbitrary<GenFile> = fc.record({
  top: fc.constantFrom('force-app', 'force-app', 'extra', 'outside'),
  dirs: fc.array(dirArb, { maxLength: 3 }),
  name: fileArb,
})

const treeArb = fc.uniqueArray(fileEntryArb, { maxLength: 25, selector: relOf })

const randomCase = (s: string, flips: boolean[]): string =>
  [...s].map((ch, i) => (flips[i % Math.max(1, flips.length)] ? ch.toUpperCase() : ch)).join('')

/** A query that is a substring of a generated path (random case) or an arbitrary short string. */
const queryArb = (files: GenFile[]): fc.Arbitrary<string> => {
  const free = fc
    .array(fc.constantFrom('a', 'B', 'c', 'x', 'f', '.', '/', 'd', 'cls', 'meta', 'force', 'zz'), {
      minLength: 1,
      maxLength: 3,
    })
    .map((parts) => parts.join(''))
  if (files.length === 0) return free
  const fromPath = fc
    .tuple(fc.constantFrom(...files.map(relOf)), fc.nat(), fc.nat(), fc.array(fc.boolean(), { minLength: 1, maxLength: 8 }))
    .map(([rel, a, b, flips]) => {
      const start = a % rel.length
      const end = start + 1 + (b % (rel.length - start))
      return randomCase(rel.slice(start, end), flips)
    })
    .filter((q) => q.trim() !== '')
  return fc.oneof(fromPath, free)
}

async function withProject<T>(files: GenFile[], run: (project: LocalProject) => Promise<T>): Promise<T> {
  const base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'od-files-search-')))
  const root = path.join(base, 'proj')
  try {
    await mkdir(root)
    await writeFile(
      path.join(root, 'sfdx-project.json'),
      JSON.stringify({ packageDirectories: [{ path: 'force-app', default: true }, { path: 'extra' }] }),
    )
    await mkdir(path.join(root, 'force-app'))
    await mkdir(path.join(root, 'extra'))
    for (const f of files) {
      const abs = path.join(root, ...relOf(f).split('/'))
      await mkdir(path.dirname(abs), { recursive: true })
      await writeFile(abs, 'x')
    }
    return await run({
      id: 'p1',
      mode: 'cli',
      label: 'P',
      root,
      defaultPackageDir: 'force-app',
      versionControl: false,
      createdAt: '2026-01-01T00:00:00.000Z',
    })
  } finally {
    await rm(base, { recursive: true, force: true })
  }
}

function expectedMatches(files: GenFile[], query: string): Set<string> {
  const needle = query.trim().toLowerCase()
  return new Set(
    files
      .filter(searchable)
      .filter((f) => f.name.toLowerCase().includes(needle) || relOf(f).toLowerCase().includes(needle))
      .map(relOf),
  )
}

describe('Property 9: File search', () => {
  it('returns only matching package files, at most the limit, and all of them when under the limit', async () => {
    await fc.assert(
      fc.asyncProperty(
        treeArb.chain((files) =>
          fc.record({
            files: fc.constant(files),
            query: queryArb(files),
            limit: fc.option(fc.integer({ min: 1, max: 400 }), { nil: undefined }),
          }),
        ),
        async ({ files, query, limit }) => {
          const result = await withProject(files, (project) => searchFiles(project, query, limit))
          const expected = expectedMatches(files, query)
          const cap = Math.min(limit ?? SEARCH_LIMIT, SEARCH_LIMIT)

          expect(result.length).toBeLessThanOrEqual(cap)
          expect(new Set(result).size).toBe(result.length)
          for (const rel of result) expect(expected.has(rel)).toBe(true)
          if (expected.size < cap) expect(new Set(result)).toEqual(expected)
          else expect(result).toHaveLength(cap)
        },
      ),
      { numRuns: 100 },
    )
  }, 300_000)

  it('caps results at 200 even when more files match and a larger limit is asked for', async () => {
    const files: GenFile[] = Array.from({ length: 210 }, (_, i) => ({
      top: 'force-app',
      dirs: [i % 2 === 0 ? 'da' : 'db'],
      name: `f${i}.cls`,
    }))
    const result = await withProject(files, (project) => searchFiles(project, 'CLS', 1000))
    const expected = expectedMatches(files, 'CLS')
    expect(result).toHaveLength(SEARCH_LIMIT)
    for (const rel of result) expect(expected.has(rel)).toBe(true)
  }, 120_000)
})
