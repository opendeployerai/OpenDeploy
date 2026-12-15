/**
 * Property 6: Scratch_Org_Definition containment.
 *
 * For all Project_Roots and generated paths, including `..` segments, absolute
 * paths, and symlinks/junctions created in a temporary folder, the resolver
 * accepts a path only when its real path is inside the Project_Root's real
 * path, and the accepted path it returns equals that real path.
 *
 * **Validates: Requirements 6.6, 14.5**
 */
import { mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DefinitionError, resolveDefinition } from './definition'

const FILE_LINK_TYPE = process.platform === 'win32' ? 'file' : undefined
const DIR_LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir'
const SEPARATORS = process.platform === 'win32' ? ['/', '\\'] : ['/']

let tmp: string
let root: string
let outside: string
let sibling: string

async function tryLink(target: string, link: string, type?: 'file' | 'dir' | 'junction'): Promise<boolean> {
  try {
    await symlink(target, link, type)
    return true
  } catch {
    return false
  }
}

function isWithin(base: string, target: string): boolean {
  const relative = path.relative(base, target)
  if (relative === '') return true
  return !(relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
}

/** Real path of the deepest existing ancestor of `absolute`, with the missing tail re-appended. */
async function realOrAncestor(absolute: string): Promise<{ real: string; exists: boolean }> {
  const missing: string[] = []
  let current = absolute
  for (;;) {
    try {
      const real = await realpath(current)
      return { real: missing.length === 0 ? real : path.join(real, ...missing.reverse()), exists: missing.length === 0 }
    } catch {
      const parent = path.dirname(current)
      if (parent === current) return { real: absolute, exists: false }
      missing.push(path.basename(current))
      current = parent
    }
  }
}

const VALID = JSON.stringify({ edition: 'Developer' })

beforeAll(async () => {
  tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'od-defprop-')))
  root = path.join(tmp, 'project')
  outside = path.join(tmp, 'outside')
  // Shares the Project_Root's name as a prefix, to catch string-prefix containment checks.
  sibling = path.join(tmp, 'project2')
  await mkdir(path.join(root, 'config'), { recursive: true })
  await mkdir(path.join(root, 'sub', 'deep'), { recursive: true })
  await mkdir(outside, { recursive: true })
  await mkdir(sibling, { recursive: true })
  await writeFile(path.join(root, 'config', 'def.json'), VALID)
  await writeFile(path.join(root, 'config', 'bad.json'), '{"features":[]}')
  await writeFile(path.join(root, 'sub', 'deep', 'inside.json'), VALID)
  await writeFile(path.join(root, 'def.json'), VALID)
  await writeFile(path.join(outside, 'def.json'), VALID)
  await writeFile(path.join(outside, 'inside.json'), VALID)
  await writeFile(path.join(sibling, 'def.json'), VALID)
  await writeFile(path.join(tmp, 'def.json'), VALID)
  // Folder links: one escaping the Project_Root, one staying inside it.
  expect(await tryLink(outside, path.join(root, 'linked-dir'), DIR_LINK_TYPE)).toBe(true)
  expect(await tryLink(path.join(root, 'config'), path.join(root, 'self-link'), DIR_LINK_TYPE)).toBe(true)
  // File links need privilege on Windows; the property still covers the rest without them.
  await tryLink(path.join(outside, 'def.json'), path.join(root, 'config', 'linked.json'), FILE_LINK_TYPE)
  await tryLink(path.join(root, 'def.json'), path.join(root, 'sub', 'linked.json'), FILE_LINK_TYPE)
})

afterAll(async () => {
  await rm(tmp, { recursive: true, force: true })
})

const segment = fc.constantFrom(
  'config',
  'sub',
  'deep',
  '..',
  '.',
  'linked-dir',
  'self-link',
  'outside',
  'project',
  'project2',
  'def.json',
  'bad.json',
  'inside.json',
  'linked.json',
  'missing.json',
)

/** Which absolute folder, if any, the generated path starts from. */
const prefix = fc.constantFrom<'none' | 'root' | 'tmp' | 'outside' | 'sibling'>('none', 'root', 'tmp', 'outside', 'sibling')

const candidate = fc
  .record({
    prefix,
    segments: fc.array(segment, { minLength: 1, maxLength: 6 }),
    sep: fc.constantFrom(...SEPARATORS),
  })
  .map(({ prefix: p, segments, sep }) => {
    const rel = segments.join(sep)
    const base = { none: '', root, tmp, outside, sibling }[p]
    return base === '' ? rel : `${base}${sep}${rel}`
  })

describe('Property 6: Scratch_Org_Definition containment', () => {
  it('accepts a project path only when its real path is inside the Project_Root, and returns that real path', async () => {
    const realRoot = await realpath(root)
    await fc.assert(
      fc.asyncProperty(candidate, async (input) => {
        const lexical = path.resolve(root, input)
        const { real, exists } = await realOrAncestor(lexical)
        const realInside = isWithin(root, lexical) && isWithin(realRoot, real)

        let result: { path: string; edition: string } | null = null
        let error: unknown = null
        try {
          result = await resolveDefinition({ kind: 'project', projectRoot: root, path: input })
        } catch (e) {
          error = e
        }

        if (result) {
          // Accepted: the returned path is the real path, and it is inside the Project_Root.
          expect(exists).toBe(true)
          expect(result.path).toBe(real)
          expect(isWithin(realRoot, result.path)).toBe(true)
          expect(result.edition).toBe('Developer')
          return
        }

        expect(error).toBeInstanceOf(DefinitionError)
        const problem = (error as DefinitionError).problem
        if (!realInside) {
          // Anything whose lexical or real location escapes the Project_Root is rejected as outside it.
          expect(problem).toBe('outside_project')
          return
        }
        // Inside the Project_Root: rejection is never "outside", and a valid real file is never rejected.
        expect(problem).not.toBe('outside_project')
        if (exists && (await stat(real)).isFile()) {
          expect(path.basename(real)).toBe('bad.json')
          expect(problem).toBe('no_edition')
        }
      }),
      { numRuns: 200 },
    )
  })
})
