import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { copySelectionIntoStaging } from './project-source'
import type { PackageDirectory } from './sfdx-project'

// Feature: local-projects-and-version-control, Property 10
// Missing selected components are reported exactly.
// **Validates: Requirements 6.5**

/** Folder names the component mapper treats specially; generated folders must not reuse them. */
const RESERVED_SEGMENTS = new Set([
  'classes',
  'triggers',
  'pages',
  'flows',
  'permissionsets',
  'objects',
  'lwc',
  'fields',
  'validationrules',
])
/** Names Windows refuses as file or folder names. */
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)$/i

// Lowercase so that folders never collide on case-insensitive file systems.
const dirSegmentArb = fc
  .stringMatching(/^[a-z0-9_]{1,6}$/)
  .filter((s) => !RESERVED_SEGMENTS.has(s) && !WINDOWS_RESERVED.test(s))

const nameArb = fc
  .stringMatching(/^[A-Za-z][A-Za-z0-9_]{0,7}$/)
  .filter((s) => !RESERVED_SEGMENTS.has(s.toLowerCase()) && !WINDOWS_RESERVED.test(s))

type Kind = 'ApexClass' | 'Flow' | 'LightningComponentBundle'
type Component = { id: string; files: string[]; pkgIndex: number; present: boolean }

/** The id and package-relative files of a component of `kind` named `name`. */
function build(kind: Kind, name: string): { id: string; files: string[] } {
  switch (kind) {
    case 'ApexClass':
      return {
        id: `ApexClass:${name}`,
        files: [`main/default/classes/${name}.cls`, `main/default/classes/${name}.cls-meta.xml`],
      }
    case 'Flow':
      return { id: `Flow:${name}`, files: [`main/default/flows/${name}.flow-meta.xml`] }
    case 'LightningComponentBundle':
      return {
        id: `LightningComponentBundle:${name}`,
        files: [`main/default/lwc/${name}/${name}.js`, `main/default/lwc/${name}/${name}.html`],
      }
  }
}

const MAX_COMPONENTS = 6

/**
 * Components spread over 1–3 package directories, each present on disk or not, and a
 * selection over them that may repeat ids. Every name is unique ignoring case, so no two
 * components share a file or a package-relative staging path.
 */
const scenarioArb = fc
  .record({
    pkgDirs: fc.uniqueArray(dirSegmentArb, { minLength: 1, maxLength: 3 }),
    specs: fc.array(
      fc.record({
        kind: fc.constantFrom<Kind>('ApexClass', 'Flow', 'LightningComponentBundle'),
        pkgIndex: fc.nat(),
        present: fc.boolean(),
      }),
      { minLength: 1, maxLength: MAX_COMPONENTS },
    ),
    names: fc.uniqueArray(nameArb, {
      minLength: MAX_COMPONENTS,
      maxLength: MAX_COMPONENTS,
      selector: (s) => s.toLowerCase(),
    }),
    picks: fc.array(fc.nat(), { maxLength: 2 * MAX_COMPONENTS }),
  })
  .map(({ pkgDirs, specs, names, picks }) => {
    const components: Component[] = specs.map((spec, i) => ({
      ...build(spec.kind, names[i]),
      pkgIndex: spec.pkgIndex % pkgDirs.length,
      present: spec.present,
    }))
    const selection = picks.map((p) => components[p % components.length])
    return { pkgDirs, components, selection }
  })

describe('Property 10: missing selected components are reported exactly', () => {
  it('reports exactly the selected ids with no files on disk and stages every other selected component', async () => {
    await fc.assert(
      fc.asyncProperty(scenarioArb, async ({ pkgDirs, components, selection }) => {
        const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'od-psrc-pbt-')))
        const root = path.join(tmp, 'project')
        const dest = path.join(tmp, 'staging')
        try {
          await mkdir(root, { recursive: true })
          for (const c of components) {
            if (!c.present) continue
            for (const f of c.files) {
              const abs = path.join(root, pkgDirs[c.pkgIndex], ...f.split('/'))
              await mkdir(path.dirname(abs), { recursive: true })
              await writeFile(abs, `content of ${c.id} ${f}`)
            }
          }
          // A file that maps to no component must never be staged or reported.
          await writeFile(path.join(root, 'README.md'), 'readme')

          const dirs: PackageDirectory[] = pkgDirs.map((p, i) => ({ path: p, default: i === 0 }))
          const ids = selection.map((c) => c.id)
          const result = await copySelectionIntoStaging(root, dirs, ids, dest)

          const unique = [...new Map(selection.map((c) => [c.id, c])).values()]
          // `new Map` keeps first-insertion order, matching the input order without duplicates.
          expect(result.missing).toEqual(unique.filter((c) => !c.present).map((c) => c.id))
          expect(result.copied).toEqual(unique.filter((c) => c.present).map((c) => c.id))

          const selectedIds = new Set(ids)
          for (const c of components) {
            for (const f of c.files) {
              const staged = path.join(dest, ...f.split('/'))
              if (c.present && selectedIds.has(c.id)) {
                expect(await readFile(staged, 'utf8')).toBe(`content of ${c.id} ${f}`)
              } else {
                await expect(stat(staged)).rejects.toMatchObject({ code: 'ENOENT' })
              }
            }
          }
        } finally {
          await rm(tmp, { recursive: true, force: true })
        }
      }),
      { numRuns: 100 },
    )
  }, 180_000)
})
