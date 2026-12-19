// Feature: org-metadata-cache, Property 1: Stored copy round trip and failed reads
//
// For any detail kind, key, value, and clock time, after a successful load
// `get` with no refresh returns that value and its Read_Time; and for any
// failing loader, the stored value and Read_Time stay exactly as they were.
//
// Runs the OrgDetailService over both OrgDetailStore implementations with an
// injected clock. Loaded values pass through the kind's codec, so the
// expected value is `schema.parse(sanitize(value))`.
//
// **Validates: Requirements 1.1, 1.3, 2.4**

import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { SANDBOX_LICENSE_TYPES } from '../orgs/args'
import { MemoryStorage } from '../storage/memory'
import { SqliteStorage } from '../storage/sqlite'
import type { OrgDetailStore, OrgSourceMode } from '../storage/types'
import { codecFor, DETAIL_KINDS, FRESHNESS_MS, type DetailKind, type DetailValue } from './kinds'
import { createOrgDetailService, DetailReadError, type Loader } from './service'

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

/* -------------------------------------------------------- generators */

const text = fc.string({ maxLength: 12 })
const name = fc.string({ minLength: 1, maxLength: 12 })
const nullableText = fc.option(text, { nil: null })
const int = fc.integer({ min: -1000, max: 100_000 })

const authorizedOrg = fc.record({
  username: name,
  alias: nullableText,
  orgId: nullableText,
  instanceUrl: nullableText,
  isSandbox: fc.boolean(),
  isScratch: fc.boolean(),
  connectedStatus: text,
  isDevHub: fc.boolean(),
  isExpired: fc.boolean(),
  expirationDate: nullableText,
})

const sobjectSummary = fc.record({
  name,
  label: text,
  createable: fc.boolean(),
  queryable: fc.boolean(),
})

const fieldInfo = fc.record({
  name,
  type: text,
  length: fc.option(int, { nil: null }),
  createable: fc.boolean(),
  updateable: fc.boolean(),
  nillable: fc.boolean(),
  externalId: fc.boolean(),
  referenceTo: fc.array(text, { maxLength: 3 }),
  relationshipOrder: fc.option(int, { nil: null }),
})

const orgChange = fc.record({
  id: name,
  type: text,
  name: text,
  modifiedBy: text,
  lastModified: text,
  kind: fc.constantFrom('changed' as const, 'deleted' as const),
  namespace: nullableText,
  displayName: text,
  installed: fc.boolean(),
})

const quotaLimit = fc.record({ max: int, remaining: int })

const VALUE_ARBS: { [K in DetailKind]: fc.Arbitrary<DetailValue[K]> } = {
  org_list: fc.array(authorizedOrg, { maxLength: 4 }),
  object_list: fc.array(sobjectSummary, { maxLength: 6 }),
  object_describe: fc.record({ summary: sobjectSummary, fields: fc.array(fieldInfo, { maxLength: 4 }) }),
  namespace_context: fc.record({ installed: fc.array(text, { maxLength: 4 }), own: nullableText }),
  tracking_support: fc.record({ supported: fc.boolean() }),
  change_listing: fc.record({ tracking: fc.boolean(), changes: fc.array(orgChange, { maxLength: 4 }) }),
  dev_hub_quota: fc.record({ active: quotaLimit, daily: quotaLimit }),
  scratch_org_list: fc.array(
    fc.record({
      id: text,
      username: text,
      orgId: text,
      edition: text,
      createdBy: text,
      createdDate: text,
      expirationDate: text,
    }),
    { maxLength: 3 },
  ),
  sandbox_list: fc.record({
    infos: fc.array(
      fc.record({
        id: text,
        name: text,
        licenseType: fc.constantFrom(...SANDBOX_LICENSE_TYPES),
        description: nullableText,
      }),
      { maxLength: 3 },
    ),
    processes: fc.array(
      fc.record({ name: text, status: text, copyProgress: int, createdDate: text }),
      { maxLength: 3 },
    ),
  }),
}

type Case = {
  [K in DetailKind]: { kind: K; value: DetailValue[K] }
}[DetailKind]

const caseArb: fc.Arbitrary<Case> = fc.oneof(
  ...DETAIL_KINDS.map((kind) => VALUE_ARBS[kind].map((value) => ({ kind, value }) as Case)),
)

type KeyParts = { mode: OrgSourceMode; scope: string; key: string }

const rawKeyArb = fc.record({
  mode: fc.constantFrom<OrgSourceMode>('cli', 'sample'),
  scope: fc.constantFrom('a@x.com', 'b@x.com'),
  key: fc.constantFrom('', 'Account', 'Contact', '30'),
})

/**
 * Keys as `detailKeys` builds them (R1.2): the Org_List is keyed by mode only,
 * so its scope and key are always empty; every other kind is scoped to an org
 * username. (An Org_List write deletes the rows of scopes not in the list, so
 * an Org_List under an org's scope would delete itself.)
 */
function keyFor(kind: DetailKind, parts: KeyParts): KeyParts {
  return kind === 'org_list' ? { mode: parts.mode, scope: '', key: '' } : parts
}

/** Clock times from 2020 to 2035, in milliseconds. */
const clockArb = fc.integer({ min: Date.UTC(2020, 0, 1), max: Date.UTC(2035, 0, 1) })

/** How a read fails: the loader throws, or returns a value that fails the kind's codec. */
const failureArb = fc.constantFrom('throws' as const, 'invalid' as const)

/** The `get` path the failing read takes. */
const pathArb = fc.constantFrom('refresh' as const, 'awaitStale' as const, 'background' as const)

function expected<K extends DetailKind>(kind: K, value: DetailValue[K]): DetailValue[K] {
  const codec = codecFor(kind)
  return codec.schema.parse(codec.sanitize(value))
}

function failingLoader(failure: 'throws' | 'invalid'): Loader<DetailKind> {
  if (failure === 'throws') {
    return async () => {
      throw Object.assign(new Error('sf failed'), { error: { kind: 'command_failed', message: 'sf failed' } })
    }
  }
  return async () => ({ not: 'a valid payload' }) as never
}

/** Lets a background read settle; both stores answer within a few macrotask turns. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

function setup(store: OrgDetailStore, mode: OrgSourceMode, startMs: number) {
  let nowMs = startMs
  const service = createOrgDetailService({
    store,
    mode: () => mode,
    now: () => new Date(nowMs),
    sleep: async () => undefined,
  })
  return {
    service,
    advance: (ms: number) => {
      nowMs += ms
    },
  }
}

/* ------------------------------------------------------------- tests */

describe.each(IMPLEMENTATIONS)('Property 1: Stored copy round trip and failed reads (%s)', (_name, open) => {
  it('a successful load is returned by a later get with its Read_Time (R1.1, R2.4)', async () => {
    await fc.assert(
      fc.asyncProperty(
        caseArb,
        rawKeyArb,
        clockArb,
        fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true }),
        async ({ kind, value }, parts, startMs, fraction) => {
          const { mode, scope, key } = keyFor(kind, parts)
          const { store, dispose } = open()
          try {
            const { service, advance } = setup(store, mode, startMs)
            const want = expected(kind, value)
            const readAt = new Date(startMs).toISOString()

            const loaded = await service.get(kind, scope, key, async () => value)
            expect(loaded.value).toEqual(want)
            expect(loaded.readAt).toBe(readAt)

            // Any later time inside the Freshness_Limit: served without loading.
            advance(Math.floor(fraction * FRESHNESS_MS[kind]))
            let calls = 0
            const again = await service.get(kind, scope, key, async () => {
              calls++
              return value
            })
            expect(calls).toBe(0)
            expect(again.value).toEqual(want)
            expect(again.readAt).toBe(readAt)
            expect(again.stale).toBe(false)
          } finally {
            dispose()
          }
        },
      ),
      { numRuns: 150 },
    )
  })

  it('a failing read keeps the stored value and Read_Time exactly (R1.3)', async () => {
    await fc.assert(
      fc.asyncProperty(
        caseArb,
        rawKeyArb,
        clockArb,
        fc.integer({ min: 0, max: 30 * 24 * 60 * 60_000 }),
        failureArb,
        pathArb,
        async ({ kind, value }, parts, startMs, laterMs, failure, path) => {
          const { mode, scope, key } = keyFor(kind, parts)
          const { store, dispose } = open()
          try {
            const { service, advance } = setup(store, mode, startMs)
            await service.get(kind, scope, key, async () => value)
            const before = await store.get(mode, kind, scope, key)
            expect(before).not.toBeNull()

            // awaitStale and background only load once the copy is stale.
            advance(path === 'refresh' ? laterMs : FRESHNESS_MS[kind] + laterMs)
            const load = failingLoader(failure)

            if (path === 'background') {
              const env = await service.get(kind, scope, key, load)
              expect(env.value).toEqual(expected(kind, value))
              expect(env.readAt).toBe(before!.readAt)
              await settle()
            } else {
              const options = path === 'refresh' ? { refresh: true } : { awaitStale: true }
              const err = await service.get(kind, scope, key, load, options).then(
                () => null,
                (e: unknown) => e,
              )
              expect(err).toBeInstanceOf(DetailReadError)
              const copy = (err as DetailReadError<DetailValue[typeof kind]>).copy
              expect(copy.value).toEqual(expected(kind, value))
              expect(copy.readAt).toBe(before!.readAt)
            }

            const after = await store.get(mode, kind, scope, key)
            expect(after!.payload).toBe(before!.payload)
            expect(after!.readAt).toBe(before!.readAt)
            const peeked = await service.peek(kind, scope, key)
            expect(peeked!.value).toEqual(expected(kind, value))
            expect(peeked!.readAt).toBe(before!.readAt)
          } finally {
            dispose()
          }
        },
      ),
      { numRuns: 150 },
    )
  })

  it('a failing read with no Stored_Copy stores nothing (R1.3)', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...DETAIL_KINDS),
        rawKeyArb,
        clockArb,
        failureArb,
        async (kind, parts, startMs, failure) => {
          const { mode, scope, key } = keyFor(kind, parts)
          const { store, dispose } = open()
          try {
            const { service } = setup(store, mode, startMs)
            await expect(service.get(kind, scope, key, failingLoader(failure))).rejects.not.toBeInstanceOf(
              DetailReadError,
            )
            expect(await service.peek(kind, scope, key)).toBeNull()
          } finally {
            dispose()
          }
        },
      ),
      { numRuns: 100 },
    )
  })
})
