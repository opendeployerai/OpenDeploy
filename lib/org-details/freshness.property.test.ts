/**
 * Feature: org-metadata-cache, Property 3: Freshness decision
 *
 * For any stored copy age, `refresh` flag, `awaitStale` flag, and
 * Freshness_Limit, the loader is called and awaited exactly when the copy is
 * missing, `refresh` is true, or the copy is stale and `awaitStale` is true; it
 * is started in the background without awaiting exactly when the copy is stale
 * and both flags are false; and it is not called otherwise. After any started
 * load succeeds, the next `get` returns its value.
 *
 * **Validates: Requirements 2.1, 2.2, 2.3, 2.7, 3.6, 5.4**
 */

import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import type { AuthorizedOrg } from '../salesforce/gateway'
import { MemoryOrgDetailStore } from '../storage/memory-org-details'
import { FRESHNESS_MS, type DetailValue } from './kinds'
import { createOrgDetailService } from './service'

const T0 = Date.parse('2026-01-01T00:00:00.000Z')
const iso = (ms: number) => new Date(ms).toISOString()

function org(username: string): AuthorizedOrg {
  return {
    username,
    alias: null,
    orgId: null,
    instanceUrl: null,
    isSandbox: false,
    isScratch: false,
    connectedStatus: 'Connected',
    isDevHub: false,
    isExpired: false,
    expirationDate: null,
  }
}

type Kind = 'org_list' | 'object_list' | 'namespace_context' | 'tracking_support'

/** Kinds with simple payloads covering the 5 minute, 24 hour, and 7 day limits. */
const SAMPLES: { [K in Kind]: { scope: string; old: DetailValue[K]; next: DetailValue[K] } } = {
  org_list: { scope: '', old: [org('old@x')], next: [org('new@x')] },
  object_list: {
    scope: 'a@x',
    old: [{ name: 'Old__c', label: 'Old', createable: true, queryable: true }],
    next: [{ name: 'New__c', label: 'New', createable: false, queryable: true }],
  },
  namespace_context: { scope: 'a@x', old: { installed: ['old'], own: null }, next: { installed: [], own: 'new' } },
  tracking_support: { scope: 'a@x', old: { supported: true }, next: { supported: false } },
}

/** How the copy got a staleAt: none, `invalidate` at a moment before now, or a row value (past or future). */
type StaleMark = { via: 'none' } | { via: 'invalidate'; atFraction: number } | { via: 'row'; offsetMs: number }

type Scenario = {
  kind: Kind
  copy: null | { ageMs: number; mark: StaleMark }
  refresh: boolean
  awaitStale: boolean
}

const scenarioArb: fc.Arbitrary<Scenario> = fc
  .constantFrom<Kind>('org_list', 'object_list', 'namespace_context', 'tracking_support')
  .chain((kind) => {
    const limit = FRESHNESS_MS[kind]
    const ageArb = fc.oneof(
      fc.integer({ min: 0, max: 3 * limit }),
      fc.constantFrom(0, limit - 1, limit, limit + 1),
    )
    const markArb: fc.Arbitrary<StaleMark> = fc.oneof(
      fc.constant<StaleMark>({ via: 'none' }),
      fc.double({ min: 0, max: 1, noNaN: true }).map<StaleMark>((atFraction) => ({ via: 'invalidate', atFraction })),
      fc.integer({ min: -limit, max: 3 * limit }).map<StaleMark>((offsetMs) => ({ via: 'row', offsetMs })),
    )
    return fc.record({
      kind: fc.constant(kind),
      copy: fc.option(fc.record({ ageMs: ageArb, mark: markArb }), { nil: null }),
      refresh: fc.boolean(),
      awaitStale: fc.boolean(),
    })
  })

/** Lets pending store operations and loader starts run. */
const flush = async () => {
  for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => (resolve = r))
  return { promise, resolve }
}

async function runScenario(s: Scenario) {
  const sample = SAMPLES[s.kind]
  const limit = FRESHNESS_MS[s.kind]
  const store = new MemoryOrgDetailStore().orgDetails
  let nowMs = T0
  const service = createOrgDetailService({ store, now: () => new Date(nowMs), mode: () => 'cli', sleep: async () => undefined })
  const kind = s.kind as 'tracking_support'
  const old = sample.old as DetailValue['tracking_support']
  const next = sample.next as DetailValue['tracking_support']

  // Build the Stored_Copy read at T0, then move the clock to T0 + age.
  let stale = false
  if (s.copy !== null) {
    const { ageMs, mark } = s.copy
    let staleAtMs: number | null = null
    if (mark.via === 'row') {
      staleAtMs = T0 + mark.offsetMs
      await store.put({ mode: 'cli', kind, scope: sample.scope, key: '', payload: JSON.stringify(old), readAt: iso(T0), staleAt: iso(staleAtMs) })
    } else {
      await service.get(kind, sample.scope, '', async () => old)
    }
    if (mark.via === 'invalidate') {
      const at = Math.floor(ageMs * mark.atFraction)
      nowMs = T0 + at
      await service.invalidate(kind, sample.scope)
      staleAtMs = T0 + at
    }
    nowMs = T0 + ageMs
    const until = staleAtMs === null ? T0 + limit : Math.min(T0 + limit, staleAtMs)
    stale = nowMs >= until
  }

  const expected: 'awaited' | 'background' | 'none' =
    s.copy === null || s.refresh || (stale && s.awaitStale) ? 'awaited' : stale ? 'background' : 'none'

  const gate = deferred<DetailValue['tracking_support']>()
  let calls = 0
  const load = () => {
    calls++
    return gate.promise
  }

  let settled = false
  const pending = service.get(kind, sample.scope, '', load, { refresh: s.refresh, awaitStale: s.awaitStale })
  void pending.then(
    () => (settled = true),
    () => (settled = true),
  )
  await flush()

  if (expected === 'awaited') {
    expect(calls).toBe(1)
    expect(settled).toBe(false)
    gate.resolve(next)
    const env = await pending
    expect(env.value).toEqual(next)
    expect(env.stale).toBe(false)
  } else if (expected === 'background') {
    expect(settled).toBe(true)
    const env = await pending
    expect(env.value).toEqual(old)
    expect(env).toMatchObject({ stale: true, refreshing: true })
    expect(calls).toBe(1)
    gate.resolve(next)
    await flush()
  } else {
    expect(settled).toBe(true)
    const env = await pending
    expect(env.value).toEqual(old)
    expect(env.stale).toBe(false)
    expect(calls).toBe(0)
  }

  // The next get returns the started load's value (or the unchanged copy) without loading.
  const unused = () => {
    throw new Error('the next get must not load')
  }
  const after = await service.get(kind, sample.scope, '', unused)
  expect(after.value).toEqual(expected === 'none' ? old : next)
  expect(calls).toBe(expected === 'none' ? 0 : 1)
}

describe('Feature: org-metadata-cache, Property 3: Freshness decision', () => {
  it('loads, background-refreshes, or serves the copy exactly as the flags and age require', async () => {
    await fc.assert(fc.asyncProperty(scenarioArb, runScenario), { numRuns: 200 })
  })
})
