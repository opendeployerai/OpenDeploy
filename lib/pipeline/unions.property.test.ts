// Feature: local-projects-and-version-control
// Property 26: Promotion selection and story change lists are correct unions.
// **Validates: Requirements 14.4, 19.5, 19.8**
//
// addChanges is exercised on both storage implementations against a reference
// model. The promotion selection is computed inline in promotion-runner.ts
// (not a pure helper), so the same union expression is checked against an
// independent model over the stories read back from storage.

import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { MemoryStorage } from '../storage/memory'
import { SqliteStorage } from '../storage/sqlite'
import type { Storage } from '../storage/types'

const componentId = fc
  .tuple(fc.constantFrom('ApexClass', 'ApexTrigger', 'LightningComponentBundle'), fc.constantFrom('A', 'B', 'C', 'D', 'E', 'F'))
  .map(([t, n]) => `${t}:${n}`)
const batch = fc.array(componentId, { maxLength: 6 })
const storyBatches = fc.array(fc.array(batch, { maxLength: 4 }), { minLength: 1, maxLength: 4 })

/** Reference: ordered union keeping first occurrence. */
function refUnion(base: string[], add: string[]): string[] {
  const out = [...base]
  for (const id of add) if (!out.includes(id)) out.push(id)
  return out
}

const factories: Array<[string, () => Storage & { close?: () => void }]> = [
  ['MemoryStorage', () => new MemoryStorage() as never],
  ['SqliteStorage(:memory:)', () => new SqliteStorage({ path: ':memory:' }) as never],
]

describe.each(factories)('Property 26 unions (%s)', (_name, make) => {
  it('addChanges unions in order and never shrinks; selection is the union over included stories', async () => {
    await fc.assert(
      fc.asyncProperty(storyBatches, fc.array(fc.boolean(), { minLength: 4, maxLength: 4 }), async (stories, included) => {
        const storage = make()
        try {
          const project = await storage.projects.create({
            mode: 'cli',
            label: 'App',
            root: '/work/App',
            defaultPackageDir: 'force-app',
          })
          const models: string[][] = []
          const ids: string[] = []
          for (let i = 0; i < stories.length; i++) {
            const story = await storage.userStories.create({ projectId: project.id, title: `S${i}`, startStageId: 's' })
            ids.push(story.id)
            let model: string[] = []
            for (const b of stories[i]) {
              const before = (await storage.userStories.get(project.id, story.id))!.changeList
              const updated = await storage.userStories.addChanges(project.id, story.id, b)
              model = refUnion(model, b)
              expect(updated.changeList).toEqual(model)
              expect(updated.changeList.slice(0, before.length)).toEqual(before) // never shrinks
              expect(new Set(updated.changeList).size).toBe(updated.changeList.length)
            }
            models.push(model)
          }

          const chosen = ids.filter((_, i) => included[i])
          const all = await storage.userStories.list(project.id)
          // Same expression as promotion-runner.ts when it builds the selection.
          const selection = [
            ...new Set(all.filter((s) => chosen.includes(s.id)).flatMap((s) => s.changeList)),
          ].sort()
          const expected = [...new Set(models.filter((_, i) => included[i]).flat())].sort()
          expect(selection).toEqual(expected)
        } finally {
          storage.close?.()
        }
      }),
      { numRuns: 100 },
    )
  })
})

describe('Property 26 reference union', () => {
  it('is idempotent and a superset of both inputs', () => {
    fc.assert(
      fc.property(batch, batch, (a, b) => {
        const u = refUnion(refUnion([], a), b)
        expect(refUnion(u, b)).toEqual(u)
        for (const id of [...a, ...b]) expect(u).toContain(id)
      }),
      { numRuns: 100 },
    )
  })
})
