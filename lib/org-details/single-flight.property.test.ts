/**
 * Feature: org-metadata-cache, Property 4: Single flight
 *
 * For any number of concurrent `get` calls for the same key while one load is
 * running, the loader runs once and every awaited caller gets the same result;
 * calls for different keys run their own loads.
 *
 * **Validates: Requirements 2.6**
 */

import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { MemoryOrgDetailStore } from '../storage/memory-org-details'
import { createOrgDetailService } from './service'

const T0 = Date.parse('2026-01-01T00:00:00.000Z')

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

type Deferred = { resolve: (v: { supported: boolean }) => void; reject: (e: unknown) => void }

/** Per key: the callers' refresh flags, and whether the load succeeds (with which value) or fails. */
const keyScenario = fc.record({
  callers: fc.array(fc.boolean(), { minLength: 1, maxLength: 8 }),
  outcome: fc.oneof(
    fc.record({ ok: fc.constant(true as const), supported: fc.boolean() }),
    fc.record({ ok: fc.constant(false as const), message: fc.string({ minLength: 1, maxLength: 20 }) }),
  ),
})

describe('Feature: org-metadata-cache, Property 4: Single flight', () => {
  it('runs one load per key for concurrent gets and gives every caller the same outcome', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(keyScenario, { minLength: 1, maxLength: 4 }), async (scenarios) => {
        const service = createOrgDetailService({
          store: new MemoryOrgDetailStore().orgDetails,
          now: () => new Date(T0),
          mode: () => 'cli',
          sleep: async () => undefined,
        })

        // One deferred per key; each caller passes its own loader so we count calls per key.
        const calls = scenarios.map(() => 0)
        const deferreds: (Deferred | null)[] = scenarios.map(() => null)
        const pending = scenarios.flatMap((scenario, k) =>
          scenario.callers.map((refresh) => {
            const load = () => {
              calls[k]++
              return new Promise<{ supported: boolean }>((resolve, reject) => {
                deferreds[k] = { resolve, reject }
              })
            }
            const scope = `user${k}@x`
            const promise = service.get('tracking_support', scope, '', load, refresh ? { refresh: true } : undefined)
            return { k, settled: promise.then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error })) }
          }),
        )

        // Let every key's load start, then settle it.
        for (let i = 0; i < 20 && deferreds.some((d) => d === null); i++) await flush()
        const errors = scenarios.map((s) => (s.outcome.ok ? null : new Error(s.outcome.message)))
        scenarios.forEach((s, k) => {
          const d = deferreds[k]
          expect(d).not.toBeNull()
          if (s.outcome.ok) d!.resolve({ supported: s.outcome.supported })
          else d!.reject(errors[k])
        })

        const results = await Promise.all(pending.map(async (p) => ({ k: p.k, result: await p.settled })))

        scenarios.forEach((s, k) => {
          expect(calls[k]).toBe(1)
          const mine = results.filter((r) => r.k === k).map((r) => r.result)
          expect(mine).toHaveLength(s.callers.length)
          if (s.outcome.ok) {
            const first = mine[0]
            expect(first.ok).toBe(true)
            for (const r of mine) {
              expect(r.ok).toBe(true)
              if (r.ok && first.ok) {
                expect(r.value).toEqual(first.value)
                expect(r.value.value).toEqual({ supported: s.outcome.supported })
              }
            }
          } else {
            for (const r of mine) {
              expect(r.ok).toBe(false)
              if (!r.ok) expect(r.error).toBe(errors[k])
            }
          }
        })
      }),
      { numRuns: 100 },
    )
  })
})
