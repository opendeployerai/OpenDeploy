// Feature: org-metadata-cache, Property 6: Removed orgs are purged
//
// For any set of stored rows across usernames and kinds and any new Org_List,
// after the Org_List is written exactly the rows whose scope is '' or a
// username in the new list remain, in that mode, and rows of the other mode
// are untouched.
//
// Tested at the store level on both OrgDetailStore implementations: writing
// the Org_List is modelled as the service does it, a `put` of the org_list row
// followed by `deleteScopesNotIn(mode, usernames)`.
//
// **Validates: Requirements 1.7**

import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { DETAIL_KINDS } from '../org-details/kinds'
import { MemoryStorage } from './memory'
import { SqliteStorage } from './sqlite'
import type { OrgDetailKind, OrgDetailRow, OrgDetailStore, OrgSourceMode } from './types'

type Harness = { store: OrgDetailStore; dispose: () => void }

const IMPLEMENTATIONS: Array<[string, () => Harness]> = [
  [
    'MemoryStorage',
    () => {
      const storage = new MemoryStorage()
      return { store: storage.orgDetails, dispose: () => {} }
    },
  ],
  [
    'SqliteStorage',
    () => {
      const storage = new SqliteStorage({ path: ':memory:' })
      return { store: storage.orgDetails, dispose: () => storage.close() }
    },
  ],
]

type Key = { mode: OrgSourceMode; kind: OrgDetailKind; scope: string; key: string }

const MODES: OrgSourceMode[] = ['cli', 'sample']

// A small pool so the new Org_List often keeps some stored usernames and drops
// others. Includes characters that must not confuse the SQL `NOT IN` list.
const USERNAMES = ['a@x.com', 'b@x.com', 'c@y.org', "o'brien@x.com", 'd%_@x.com', 'A@X.COM']

const keyArb: fc.Arbitrary<Key> = fc.record({
  mode: fc.constantFrom(...MODES),
  kind: fc.constantFrom<OrgDetailKind>(...DETAIL_KINDS),
  scope: fc.constantFrom('', ...USERNAMES),
  key: fc.constantFrom('', 'Account', 'Contact', '30'),
})

const keyId = (k: Key) => [k.mode, k.kind, k.scope, k.key].join('\u0000')

const timeArb = fc
  .integer({ min: 0, max: 600 })
  .map((s) => new Date(Date.UTC(2025, 0, 1, 0, 0, s)).toISOString())

const storedArb = fc.uniqueArray(
  fc.record({ k: keyArb, payload: fc.json(), readAt: timeArb, staleAt: fc.option(timeArb, { nil: null }) }),
  { maxLength: 30, selector: (r) => keyId(r.k) },
)

// The new Org_List: some pool usernames plus names never stored.
const newListArb = fc.tuple(
  fc.subarray(USERNAMES),
  fc.uniqueArray(fc.stringMatching(/^[a-z]{1,6}@new\.com$/), { maxLength: 3 }),
)

const get = (store: OrgDetailStore, k: Key) => store.get(k.mode, k.kind, k.scope, k.key)

describe.each(IMPLEMENTATIONS)('%s org detail purge (Property 6)', (_name, make) => {
  it('keeps exactly the rows scoped to "" or a listed username in the written mode', async () => {
    await fc.assert(
      fc.asyncProperty(
        storedArb,
        fc.constantFrom(...MODES),
        newListArb,
        fc.json(),
        timeArb,
        async (stored, mode, [kept, added], orgListPayload, orgListReadAt) => {
          const { store, dispose } = make()
          try {
            for (const r of stored) {
              await store.put({ ...r.k, payload: r.payload, readAt: r.readAt, staleAt: r.staleAt })
            }
            const before = new Map<string, OrgDetailRow | null>()
            for (const r of stored) before.set(keyId(r.k), await get(store, r.k))

            const usernames = [...kept, ...added]
            const orgListKey: Key = { mode, kind: 'org_list', scope: '', key: '' }
            await store.put({ ...orgListKey, payload: orgListPayload, readAt: orgListReadAt, staleAt: null })
            const deleted = await store.deleteScopesNotIn(mode, usernames)

            const listed = new Set(usernames)
            let expectedDeleted = 0
            for (const r of stored) {
              if (keyId(r.k) === keyId(orgListKey)) continue // replaced by the new Org_List
              const after = await get(store, r.k)
              const remains = r.k.mode !== mode || r.k.scope === '' || listed.has(r.k.scope)
              if (remains) {
                expect(after).toEqual(before.get(keyId(r.k)))
              } else {
                expect(after).toBeNull()
                expectedDeleted++
              }
            }
            expect(deleted).toBe(expectedDeleted)
            expect(await get(store, orgListKey)).toMatchObject({ payload: orgListPayload, readAt: orgListReadAt })
          } finally {
            dispose()
          }
        },
      ),
      { numRuns: 100 },
    )
  })
})
