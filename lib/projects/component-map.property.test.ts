import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { SupportedMetadataType } from '@/lib/salesforce/metadata-types'
import { componentIdToFiles, filePathToComponentId } from './component-map'
import type { PackageDirectory } from './sfdx-project'

// Feature: local-projects-and-version-control, Property 4
// Every file of a component maps to the same component id.
// **Validates: Requirements 5.6, 6.7**

/** Folder names the mapper treats specially; generated folders must not reuse them. */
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
const prefixArb = fc.array(dirSegmentArb, { maxLength: 3 })

const nameArb = fc
  .stringMatching(/^[A-Za-z][A-Za-z0-9_]{0,7}$/)
  .filter((s) => !RESERVED_SEGMENTS.has(s.toLowerCase()) && !WINDOWS_RESERVED.test(s))

/** Relative paths (under an LWC bundle folder) of the bundle's files; distinct, always with an extension. */
const bundleFilesArb = fc.uniqueArray(
  fc
    .record({
      sub: fc.constantFrom('', '__tests__/', 'utils/', 'utils/deep/'),
      base: fc.stringMatching(/^[a-z][a-z0-9]{0,5}$/).filter((s) => !WINDOWS_RESERVED.test(s)),
      ext: fc.constantFrom('.js', '.html', '.css', '.js-meta.xml', '.svg', '.test.js'),
    })
    .map(({ sub, base, ext }) => `${sub}${base}${ext}`),
  { minLength: 1, maxLength: 4, selector: (f) => f.toLowerCase() },
)

type Kind = SupportedMetadataType
const kindArb = fc.constantFrom<Kind>(
  'ApexClass',
  'ApexTrigger',
  'ApexPage',
  'LightningComponentBundle',
  'Flow',
  'CustomObject',
  'CustomField',
  'ValidationRule',
  'PermissionSet',
)

type ComponentSpec = { kind: Kind; prefix: string[]; bundleFiles: string[]; pkgIndex: number }
type Component = { id: string; files: string[]; pkgIndex: number }

const specArb: fc.Arbitrary<ComponentSpec> = fc.record({
  kind: kindArb,
  prefix: prefixArb,
  bundleFiles: bundleFilesArb,
  pkgIndex: fc.nat(),
})

/** The id and package-relative files of a component built from a spec and two names. */
function buildComponent(spec: ComponentSpec, name: string, member: string): Omit<Component, 'pkgIndex'> {
  const at = (...segs: string[]) => [...spec.prefix, ...segs].join('/')
  switch (spec.kind) {
    case 'ApexClass':
      return { id: `ApexClass:${name}`, files: [at('classes', `${name}.cls`), at('classes', `${name}.cls-meta.xml`)] }
    case 'ApexTrigger':
      return {
        id: `ApexTrigger:${name}`,
        files: [at('triggers', `${name}.trigger`), at('triggers', `${name}.trigger-meta.xml`)],
      }
    case 'ApexPage':
      return { id: `ApexPage:${name}`, files: [at('pages', `${name}.page`), at('pages', `${name}.page-meta.xml`)] }
    case 'Flow':
      return { id: `Flow:${name}`, files: [at('flows', `${name}.flow-meta.xml`)] }
    case 'PermissionSet':
      return { id: `PermissionSet:${name}`, files: [at('permissionsets', `${name}.permissionset-meta.xml`)] }
    case 'LightningComponentBundle':
      return { id: `LightningComponentBundle:${name}`, files: spec.bundleFiles.map((f) => at('lwc', name, f)) }
    case 'CustomObject':
      return { id: `CustomObject:${name}`, files: [at('objects', name, `${name}.object-meta.xml`)] }
    case 'CustomField':
      return {
        id: `CustomField:${name}.${member}`,
        files: [at('objects', name, 'fields', `${member}.field-meta.xml`)],
      }
    case 'ValidationRule':
      return {
        id: `ValidationRule:${name}.${member}`,
        files: [at('objects', name, 'validationRules', `${member}.validationRule-meta.xml`)],
      }
  }
}

const MAX_COMPONENTS = 4

/**
 * A target component plus unrelated noise components spread over 1–3 package directories.
 * Every name is unique ignoring case, so no two components share a file or folder on disk.
 */
const scenarioArb = fc
  .record({
    pkgDirs: fc.uniqueArray(dirSegmentArb, { minLength: 1, maxLength: 3 }),
    specs: fc.array(specArb, { minLength: 1, maxLength: MAX_COMPONENTS }),
    names: fc.uniqueArray(nameArb, {
      minLength: 2 * MAX_COMPONENTS,
      maxLength: 2 * MAX_COMPONENTS,
      selector: (s) => s.toLowerCase(),
    }),
  })
  .map(({ pkgDirs, specs, names }) => {
    const components: Component[] = specs.map((spec, i) => ({
      ...buildComponent(spec, names[2 * i], names[2 * i + 1]),
      pkgIndex: spec.pkgIndex % pkgDirs.length,
    }))
    return { pkgDirs, components, target: components[0] }
  })

describe('Property 4: every file of a component maps to the same component id', () => {
  it('maps the main file, -meta.xml sibling, and every bundle file to the one Type:FullName id', () => {
    fc.assert(
      fc.property(specArb, nameArb, nameArb, fc.boolean(), (spec, name, member, backslashes) => {
        const { id, files } = buildComponent(spec, name, member)
        for (const file of files) {
          const rel = backslashes ? file.replace(/\//g, '\\') : file
          expect(filePathToComponentId(rel)).toBe(id)
        }
      }),
      { numRuns: 300 },
    )
  })

  it('componentIdToFiles returns exactly the component files, whichever package directory holds them', async () => {
    await fc.assert(
      fc.asyncProperty(scenarioArb, async ({ pkgDirs, components, target }) => {
        const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'od-cmap-pbt-')))
        try {
          const put = async (rel: string) => {
            const abs = path.join(root, rel)
            await mkdir(path.dirname(abs), { recursive: true })
            await writeFile(abs, 'x')
          }
          for (const c of components) {
            for (const f of c.files) await put(`${pkgDirs[c.pkgIndex]}/${f}`)
          }
          // A copy of the target outside every package directory must not be returned.
          for (const f of target.files) await put(`outside-pkg/${f}`)

          const dirs: PackageDirectory[] = pkgDirs.map((p, i) => ({ path: p, default: i === 0 }))
          const expected = target.files.map((f) => `${pkgDirs[target.pkgIndex]}/${f}`).sort()
          expect(await componentIdToFiles(root, dirs, target.id)).toEqual(expected)
        } finally {
          await rm(root, { recursive: true, force: true })
        }
      }),
      { numRuns: 100 },
    )
  }, 120_000)
})
