// Feature: local-projects-and-version-control, Property 6
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { filePathToComponentId } from './component-map'
import { diffSnapshot, type LocalChangeClass, type SnapshotContent } from './snapshot'

/**
 * Property 6: Local-change classification matches the snapshot diff.
 * **Validates: Requirements 4.1, 4.4**
 */

// A small pool of root-relative paths: multi-file components (class + meta, LWC bundle,
// object + field) and files that map to no supported component, so groups overlap often.
const PATHS = [
  'force-app/main/default/classes/A.cls',
  'force-app/main/default/classes/A.cls-meta.xml',
  'force-app/main/default/classes/B.cls',
  'force-app/main/default/classes/B.cls-meta.xml',
  'force-app/main/default/lwc/card/card.js',
  'force-app/main/default/lwc/card/card.html',
  'force-app/main/default/lwc/card/card.js-meta.xml',
  'force-app/main/default/objects/Acc__c/Acc__c.object-meta.xml',
  'force-app/main/default/objects/Acc__c/fields/F__c.field-meta.xml',
  'force-app/main/default/flows/Go.flow-meta.xml',
  'force-app/main/default/README.md',
  'force-app/main/default/staticresources/logo.png',
]

const pathArb = fc.constantFrom(...PATHS)
// Few distinct hashes so "same path, same hash" is common.
const hashArb = fc.constantFrom('h0', 'h1', 'h2')

const filesArb = fc
  .array(fc.tuple(pathArb, hashArb), { maxLength: PATHS.length })
  .map((entries) => new Map<string, string>(entries))

const toSnapshot = (files: Map<string, string>): SnapshotContent => ({
  files: [...files].map(([path, sha256]) => ({ path, sha256 })),
})

// Current is either independent of the baseline or the baseline with a few edits/removals,
// so unchanged files and fully deleted/added components are both reached often.
const pairArb = fc.oneof(
  fc.tuple(filesArb, filesArb),
  fc
    .tuple(
      filesArb,
      fc.array(fc.tuple(pathArb, fc.option(hashArb, { nil: null })), { maxLength: 4 }),
    )
    .map(([baseline, edits]) => {
      const current = new Map(baseline)
      for (const [p, h] of edits) {
        if (h === null) current.delete(p)
        else current.set(p, h)
      }
      return [baseline, current] as [Map<string, string>, Map<string, string>]
    }),
)

function expectedComponentId(path: string): string {
  return filePathToComponentId(path) ?? `unknown:${path}`
}

function expectedFileClass(old: string | undefined, now: string | undefined): LocalChangeClass | null {
  if (old === undefined && now !== undefined) return 'added'
  if (old !== undefined && now === undefined) return 'deleted'
  if (old !== undefined && now !== undefined && old !== now) return 'modified'
  return null
}

describe('Property 6: local-change classification matches the snapshot diff', () => {
  it('classifies files and components per the snapshot diff, omitting unchanged files', () => {
    fc.assert(
      fc.property(pairArb, ([baseline, current]) => {
        const changes = diffSnapshot(toSnapshot(baseline), toSnapshot(current))

        // Reference model: per-file class and per-component file sets.
        const allPaths = new Set([...baseline.keys(), ...current.keys()])
        const expectedFiles = new Map<string, LocalChangeClass>()
        const componentPaths = new Map<string, string[]>()
        for (const p of allPaths) {
          const cls = expectedFileClass(baseline.get(p), current.get(p))
          if (cls !== null) expectedFiles.set(p, cls)
          const id = expectedComponentId(p)
          componentPaths.set(id, [...(componentPaths.get(id) ?? []), p])
        }

        // Every reported file is classified correctly, belongs to its component,
        // and appears exactly once; unchanged files appear nowhere.
        const reported = new Map<string, LocalChangeClass>()
        for (const change of changes) {
          expect(change.files.length).toBeGreaterThan(0)
          for (const f of change.files) {
            expect(reported.has(f.path)).toBe(false)
            reported.set(f.path, f.class)
            expect(expectedComponentId(f.path)).toBe(change.id)
          }
        }
        expect(reported).toEqual(expectedFiles)

        // A component is reported iff it has at least one changed file.
        const expectedIds = [...componentPaths.keys()]
          .filter((id) => componentPaths.get(id)!.some((p) => expectedFiles.has(p)))
          .sort()
        expect(changes.map((c) => c.id)).toEqual(expectedIds)

        // Component class: deleted iff all its files are deleted, added iff all are added.
        for (const change of changes) {
          const paths = componentPaths.get(change.id)!
          const allDeleted = paths.every((p) => expectedFiles.get(p) === 'deleted')
          const allAdded = paths.every((p) => expectedFiles.get(p) === 'added')
          const expected: LocalChangeClass = allDeleted ? 'deleted' : allAdded ? 'added' : 'modified'
          expect(change.class).toBe(expected)

          // Unmapped files are reported as `unknown:<path>` components.
          if (change.id.startsWith('unknown:')) {
            expect(change.type).toBe('unknown')
            expect(change.files.map((f) => f.path)).toEqual([change.fullName])
            expect(change.id).toBe(`unknown:${change.fullName}`)
          } else {
            expect(`${change.type}:${change.fullName}`).toBe(change.id)
          }
        }
      }),
      { numRuns: 200 },
    )
  })
})
