// Feature: salesforce-cli-integration, Property 13
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { DiffLine } from '../line-diff'
import { compareChange } from './compare'

/**
 * Property 13: Comparison classification matches the retrieved files.
 * **Validates: Requirements 8.2, 8.3**
 */

// A small path pool so source and target maps overlap often.
const pathArb = fc.constantFrom(
  'classes/A.cls',
  'classes/A.cls-meta.xml',
  'classes/B.cls',
  'objects/Account/Account.object-meta.xml',
  'objects/Account/fields/Name__c.field-meta.xml',
  'lwc/card/card.js',
)

// Lines from a tiny alphabet so contents collide and share lines.
const contentArb = fc
  .array(fc.constantFrom('', 'a', 'b', 'c', '<x/>', '  d'), { maxLength: 6 })
  .map((lines) => lines.join('\n'))

const fileMapArb = (minLength: number) =>
  fc
    .array(fc.tuple(pathArb, contentArb), { minLength, maxLength: 6 })
    .map((entries) => new Map<string, string>(entries))

// Target is sometimes derived from the source so `unchanged` is reached often.
const pairArb = fc.oneof(
  fc.tuple(fileMapArb(1), fileMapArb(0)),
  fileMapArb(1).map((source) => [source, new Map(source)] as [Map<string, string>, Map<string, string>]),
  fc
    .tuple(fileMapArb(1), fc.array(fc.tuple(pathArb, contentArb), { maxLength: 2 }))
    .map(([source, edits]) => {
      const target = new Map(source)
      for (const [p, c] of edits) target.set(p, c)
      return [source, target] as [Map<string, string>, Map<string, string>]
    }),
)

function sameFiles(a: Map<string, string>, b: Map<string, string>): boolean {
  if (a.size !== b.size) return false
  for (const [p, c] of a) if (b.get(p) !== c) return false
  return true
}

const sourceSide = (lines: DiffLine[]) => lines.filter((l) => l.kind !== 'removed').map((l) => l.text)
const targetSide = (lines: DiffLine[]) => lines.filter((l) => l.kind !== 'added').map((l) => l.text)

describe('Property 13: comparison classification matches the retrieved files', () => {
  it('classifies the change and lists every path once with a reconstructing diff', () => {
    fc.assert(
      fc.property(pairArb, ([source, target]) => {
        const result = compareChange(source, target)

        // Req 8.2: change-level status.
        const expected = target.size === 0 ? 'new' : sameFiles(source, target) ? 'unchanged' : 'modified'
        expect(result.status).toBe(expected)

        // Req 8.3: every path from either map exactly once, sorted.
        const allPaths = [...new Set([...source.keys(), ...target.keys()])].sort()
        expect(result.files.map((f) => f.path)).toEqual(allPaths)

        for (const file of result.files) {
          const after = source.get(file.path)
          const before = target.get(file.path)
          const expectedStatus =
            before === undefined ? 'added' : after === undefined ? 'removed' : before === after ? 'unchanged' : 'modified'
          expect(file.status).toBe(expectedStatus)

          // The diff's two sides rebuild the two files (a missing file is no lines).
          expect(sourceSide(file.lines)).toEqual(after === undefined ? [] : after.split('\n'))
          expect(targetSide(file.lines)).toEqual(before === undefined ? [] : before.split('\n'))
          if (file.status === 'unchanged') expect(file.lines.every((l) => l.kind === 'same')).toBe(true)
        }
      }),
      { numRuns: 200 },
    )
  })
})
