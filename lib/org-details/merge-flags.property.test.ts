/**
 * Feature: org-metadata-cache, Property 8: Describe updates the object list
 *
 * For any stored Object_List and any describe summary of one object, after
 * `mergeObjectFlags` that object's queryable and createable flags equal the
 * describe's, every other entry is unchanged, and an object not yet in the
 * list is added.
 *
 * **Validates: Requirements 4.5**
 */

import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import type { SObjectSummary } from '../data-migration/describe'
import { MemoryOrgDetailStore } from '../storage/memory-org-details'
import { detailKeys } from './kinds'
import { createOrgDetailService } from './service'

const USERNAME = 'admin@example.com'
const READ_AT = '2026-01-01T00:00:00.000Z'
const NOW = Date.parse('2026-01-01T01:00:00.000Z')

const nameArb = fc.stringMatching(/^[A-Za-z][A-Za-z0-9_]{0,15}$/)

const summaryArb = (name: fc.Arbitrary<string>): fc.Arbitrary<SObjectSummary> =>
  fc.record({ name, label: fc.string({ maxLength: 20 }), createable: fc.boolean(), queryable: fc.boolean() })

const objectListArb = fc.uniqueArray(summaryArb(nameArb), { maxLength: 20, selector: (s) => s.name })

/** A stored list plus a describe summary for an object in it or a new one. */
const caseArb = objectListArb.chain((list) => {
  const newObject = summaryArb(nameArb.filter((name) => !list.some((entry) => entry.name === name)))
  const describe =
    list.length === 0
      ? newObject
      : fc.oneof(
          fc.constantFrom(...list).chain((entry) => summaryArb(fc.constant(entry.name))),
          newObject,
        )
  return fc.tuple(fc.constant(list), describe, fc.option(fc.constant('2026-01-01T00:30:00.000Z'), { nil: null }))
})

describe('Feature: org-metadata-cache, Property 8: Describe updates the object list', () => {
  it('sets the described object flags, keeps every other entry, and adds a missing object', async () => {
    await fc.assert(
      fc.asyncProperty(caseArb, async ([list, summary, staleAt]) => {
        const store = new MemoryOrgDetailStore().orgDetails
        const service = createOrgDetailService({ store, mode: () => 'cli', now: () => new Date(NOW) })
        const { kind, scope, key } = detailKeys.objectList(USERNAME)
        await store.put({ mode: 'cli', kind, scope, key, payload: JSON.stringify(list), readAt: READ_AT, staleAt })

        await service.mergeObjectFlags(USERNAME, summary)

        const row = await store.get('cli', kind, scope, key)
        expect(row).not.toBeNull()
        const merged = JSON.parse(row!.payload) as SObjectSummary[]

        const existing = list.find((entry) => entry.name === summary.name)
        const target = merged.filter((entry) => entry.name === summary.name)
        expect(target).toHaveLength(1)
        expect(target[0].queryable).toBe(summary.queryable)
        expect(target[0].createable).toBe(summary.createable)
        if (existing) {
          expect(merged).toHaveLength(list.length)
          expect(target[0].label).toBe(existing.label)
        } else {
          expect(merged).toHaveLength(list.length + 1)
          expect(target[0]).toEqual(summary)
        }

        const others = merged.filter((entry) => entry.name !== summary.name)
        expect(others).toEqual(list.filter((entry) => entry.name !== summary.name))

        // The merge keeps the list's Read_Time and stale mark.
        expect(row!.readAt).toBe(READ_AT)
        expect(row!.staleAt).toBe(staleAt)
      }),
      { numRuns: 100 },
    )
  })
})
