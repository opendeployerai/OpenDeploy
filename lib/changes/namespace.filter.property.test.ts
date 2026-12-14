import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { filterChangeList } from './namespace'

// Feature: pipeline-project-ux-and-org-tracking, Property 14: Installed filtering and namespace counts
// **Validates: Requirements 7.2, 7.3, 7.4**

type Item = { id: number; namespace: string | null; installed: boolean }

const namespaceArb = fc.constantFrom<string | null>(null, 'acme', 'pkgA', 'pkgB', 'own')

const changesArb = fc
  .array(fc.record({ namespace: namespaceArb, installed: fc.boolean() }), { maxLength: 40 })
  .map((rows) => rows.map((r, id): Item => ({ id, ...r })))

const selectionArb = fc.option(fc.uniqueArray(namespaceArb, { maxLength: 5 }), { nil: undefined })

describe('Property 14: Installed filtering and namespace counts', () => {
  it('hides exactly the installed components, counts per namespace, then filters by namespace', () => {
    fc.assert(
      fc.property(changesArb, fc.boolean(), selectionArb, (changes, showInstalled, namespaces) => {
        const result = filterChangeList(changes, { showInstalled, namespaces })

        // Req 7.2, 7.3: hide exactly the installed ones unless showInstalled.
        const considered = showInstalled ? changes : changes.filter((c) => !c.installed)
        const installedCount = changes.filter((c) => c.installed).length
        expect(result.hiddenInstalledCount).toBe(showInstalled ? 0 : installedCount)

        // Req 7.4: counts cover the considered changes, before the namespace filter.
        let sum = 0
        for (const [ns, count] of result.namespaceCounts) {
          expect(count).toBe(considered.filter((c) => c.namespace === ns).length)
          expect(count).toBeGreaterThan(0)
          sum += count
        }
        expect(sum).toBe(considered.length)

        // Namespace filter keeps exactly the selected namespaces, in input order.
        const selected = namespaces && namespaces.length > 0 ? new Set(namespaces) : null
        const expected = selected ? considered.filter((c) => selected.has(c.namespace)) : considered
        expect(result.visible.map((c) => c.id)).toEqual(expected.map((c) => c.id))
        if (!showInstalled) expect(result.visible.every((c) => !c.installed)).toBe(true)
      }),
      { numRuns: 200 },
    )
  })
})
