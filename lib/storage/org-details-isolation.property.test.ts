// Feature: org-metadata-cache, Property 2: Key isolation
//
// For any two keys (mode, kind, scope, key) that differ in at least one part,
// writing, invalidating, or refreshing one never changes what `get` returns
// for the other; and equal keys always read the same row.
//
// Tested at the store level on both OrgDetailStore implementations. A
// markStale with key null touches every key of its (mode, kind, scope) by
// design, so it is only applied when the other key has a different triple.
//
// **Validates: Requirements 1.2, 1.8**

import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { DETAIL_KINDS } from '../org-details/kinds'
import { MemoryStorage } from './memory'
import { SqliteStorage } from './sqlite'
import type { OrgDetailKind, OrgDetailStore, OrgSourceMode } from './types'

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

// Small alphabets so generated keys often share some parts and differ in one.
const keyArb: fc.Arbitrary<Key> = fc.record({
  mode: fc.constantFrom<OrgSourceMode>('cli', 'sample'),
  kind: fc.constantFrom<OrgDetailKind>(...DETAIL_KINDS),
  scope: fc.constantFrom('', 'a@x.com', 'b@x.com'),
  key: fc.constantFrom('', 'Account', 'Contact', '30'),
})

const sameKey = (a: Key, b: Key) => a.mode === b.mode && a.kind === b.kind && a.scope === b.scope && a.key === b.key
const sameTriple = (a: Key, b: Key) => a.mode === b.mode && a.kind === b.kind && a.scope === b.scope

const timeArb = fc
  .integer({ min: 0, max: 600 })
  .map((s) => new Date(Date.UTC(2025, 0, 1, 0, 0, s)).toISOString())

type Op =
  | { op: 'put'; payload: string; readAt: string; staleAt: string | null }
  | { op: 'markStale'; all: boolean; at: string }
  | { op: 'takeLease'; until: string; now: string }
  | { op: 'releaseLease'; error: { kind: string; message: string; at: string } | null }

const opArb: fc.Arbitrary<Op> = fc.oneof(
  fc.record({
    op: fc.constant('put' as const),
    payload: fc.json(),
    readAt: timeArb,
    staleAt: fc.option(timeArb, { nil: null }),
  }),
  fc.record({ op: fc.constant('markStale' as const), all: fc.boolean(), at: timeArb }),
  fc.record({ op: fc.constant('takeLease' as const), until: timeArb, now: timeArb }),
  fc.record({
    op: fc.constant('releaseLease' as const),
    error: fc.option(
      fc.record({ kind: fc.constantFrom('timeout', 'command_failed'), message: fc.string(), at: timeArb }),
      { nil: null },
    ),
  }),
)

async function apply(store: OrgDetailStore, k: Key, op: Op): Promise<void> {
  switch (op.op) {
    case 'put':
      await store.put({ ...k, payload: op.payload, readAt: op.readAt, staleAt: op.staleAt })
      return
    case 'markStale':
      await store.markStale(k.mode, k.kind, k.scope, op.all ? null : k.key, op.at)
      return
    case 'takeLease':
      await store.takeLease(k.mode, k.kind, k.scope, k.key, op.until, op.now)
      return
    case 'releaseLease':
      await store.releaseLease(k.mode, k.kind, k.scope, k.key, op.error ?? undefined)
      return
  }
}

const get = (store: OrgDetailStore, k: Key) => store.get(k.mode, k.kind, k.scope, k.key)

describe.each(IMPLEMENTATIONS)('%s org detail key isolation (Property 2)', (_name, make) => {
  it('operations on one key never change what get returns for a different key', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.tuple(keyArb, keyArb).filter(([a, b]) => !sameKey(a, b)),
        fc.option(fc.record({ payload: fc.json(), readAt: timeArb }), { nil: null }),
        fc.boolean(),
        fc.array(opArb, { minLength: 1, maxLength: 12 }),
        async ([a, b], seedB, leaseB, ops) => {
          const { store, dispose } = make()
          try {
            if (seedB) await store.put({ ...b, payload: seedB.payload, readAt: seedB.readAt, staleAt: null })
            if (leaseB) await store.takeLease(b.mode, b.kind, b.scope, b.key, '2025-01-01T01:00:00.000Z', '2025-01-01T00:00:00.000Z')
            const before = await get(store, b)

            for (const op of ops) {
              // markStale(null) covers every key of the triple by design.
              const effective = op.op === 'markStale' && op.all && sameTriple(a, b) ? { ...op, all: false } : op
              await apply(store, a, effective)
              expect(await get(store, b)).toEqual(before)
            }

            // B's lease state is untouched too: a held lease stays held, a free one is still free.
            const tookB = await store.takeLease(
              b.mode,
              b.kind,
              b.scope,
              b.key,
              '2025-01-01T02:00:00.000Z',
              '2025-01-01T00:30:00.000Z',
            )
            expect(tookB).toBe(!leaseB)
          } finally {
            dispose()
          }
        },
      ),
      { numRuns: 100 },
    )
  })

  it('equal keys always read the same row', async () => {
    await fc.assert(
      fc.asyncProperty(keyArb, fc.array(opArb, { minLength: 1, maxLength: 12 }), async (k, ops) => {
        const { store, dispose } = make()
        try {
          for (const op of ops) {
            await apply(store, k, op)
            // A key built independently from the same parts reads the same row.
            const copy: Key = { mode: k.mode, kind: k.kind, scope: `${k.scope}`, key: `${k.key}` }
            const first = await get(store, k)
            expect(await get(store, copy)).toEqual(first)
            if (op.op === 'put') {
              expect(first).toMatchObject({ ...k, payload: op.payload, readAt: op.readAt })
            }
          }
        } finally {
          dispose()
        }
      }),
      { numRuns: 100 },
    )
  })
})
