/**
 * Property 35: The session limiter never admits more than its limits.
 *
 * **Validates: Requirements 20.1, 20.2, 20.3, 20.5**
 *
 * Random sequences of acquire (mutating, read-only, wait_for_job), release (of
 * a random held handle, including double releases), and clock advances run
 * against the real limiter and a simple model. The limiter must agree with the
 * model on every decision, never exceed its limits, and every window refusal
 * must carry a retryAfterSeconds of at least 1 after which a retry succeeds.
 */
import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { createSessionLimiter, LIMITS, WINDOW_MS, type LimiterTool } from './rate-limit'

type Op =
  | { kind: 'acquire'; tool: 'mutating' | 'read' | 'wait' }
  | { kind: 'release'; pick: number }
  | { kind: 'doubleRelease'; pick: number }
  | { kind: 'advance'; ms: number }

const TOOLS: Record<'mutating' | 'read' | 'wait', LimiterTool> = {
  mutating: { name: 'deploy', mutating: true, isWait: false },
  read: { name: 'list_projects', mutating: false, isWait: false },
  wait: { name: 'wait_for_job', mutating: false, isWait: true },
}

const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 6, arbitrary: fc.record({ kind: fc.constant('acquire' as const), tool: fc.constant('mutating' as const) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('acquire' as const), tool: fc.constant('read' as const) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('acquire' as const), tool: fc.constant('wait' as const) }) },
  { weight: 5, arbitrary: fc.record({ kind: fc.constant('release' as const), pick: fc.nat() }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('doubleRelease' as const), pick: fc.nat() }) },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant('advance' as const),
      // Mostly short steps so the 30-per-minute window fills; rarely a long jump.
      ms: fc.oneof(
        { weight: 29, arbitrary: fc.integer({ min: 0, max: 1_500 }) },
        { weight: 1, arbitrary: fc.integer({ min: 0, max: 2 * WINDOW_MS }) },
      ),
    }),
  },
)

interface Handle {
  release(): void
  isWait: boolean
  released: boolean
}

describe('Property 35: session limiter never admits more than its limits', () => {
  it('agrees with the model and respects every limit', () => {
    // Tallies refusals across runs so the test proves each limit was exercised.
    const seen = { calls: 0, waits: 0, mutations: 0 }
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 1e12 }), fc.array(opArb, { minLength: 1, maxLength: 300, size: 'max' }), (start, ops) => {
        let clock = start
        const limiter = createSessionLimiter({ now: () => clock })

        // Model state.
        let calls = 0
        let waits = 0
        const admittedMutations: number[] = []
        const handles: Handle[] = []

        const inWindow = (t: number) => admittedMutations.filter((m) => m > t - WINDOW_MS && m <= t).length

        const acquire = (which: 'mutating' | 'read' | 'wait') => {
          const tool = TOOLS[which]
          const expectRefusal: 'calls' | 'waits' | 'mutations' | null = tool.isWait
            ? waits >= LIMITS.concurrentWaits
              ? 'waits'
              : null
            : calls >= LIMITS.concurrentCalls
              ? 'calls'
              : tool.mutating && inWindow(clock) >= LIMITS.mutatingPerMinute
                ? 'mutations'
                : null

          const result = limiter.acquire(tool)
          if (expectRefusal === null) {
            expect(result.ok).toBe(true)
          } else {
            expect(result).toMatchObject({ ok: false, limit: expectRefusal })
          }
          if (!result.ok) {
            expect(result.retryAfterSeconds).toBeGreaterThanOrEqual(1)
            expect(Number.isInteger(result.retryAfterSeconds)).toBe(true)
            seen[result.limit] += 1
            return result
          }

          if (tool.isWait) waits += 1
          else calls += 1
          if (tool.mutating) admittedMutations.push(clock)
          handles.push({ release: result.release, isWait: tool.isWait, released: false })

          expect(calls).toBeLessThanOrEqual(LIMITS.concurrentCalls)
          expect(waits).toBeLessThanOrEqual(LIMITS.concurrentWaits)
          expect(inWindow(clock)).toBeLessThanOrEqual(LIMITS.mutatingPerMinute)
          return result
        }

        for (const op of ops) {
          if (op.kind === 'advance') {
            clock += op.ms
          } else if (op.kind === 'release' || op.kind === 'doubleRelease') {
            // 'release' frees a live handle; 'doubleRelease' re-releases one already freed.
            const pool = handles.filter((h) => h.released === (op.kind === 'doubleRelease'))
            if (pool.length === 0) continue
            const h = pool[op.pick % pool.length]
            h.release()
            if (!h.released) {
              h.released = true
              if (h.isWait) waits -= 1
              else calls -= 1
            }
          } else {
            const result = acquire(op.tool)
            if (!result.ok && result.limit === 'mutations') {
              // R20.5: after retryAfterSeconds, with nothing else changed, the
              // window no longer refuses the same call.
              clock += result.retryAfterSeconds * 1000
              const retry = acquire(op.tool)
              expect(retry.ok).toBe(true)
            }
          }
        }

        // Every 60 s window ending at an admission holds at most 30 mutations.
        for (const t of admittedMutations) {
          expect(inWindow(t)).toBeLessThanOrEqual(LIMITS.mutatingPerMinute)
        }
      }),
      { numRuns: 200 },
    )
    expect(seen.calls).toBeGreaterThan(0)
    expect(seen.waits).toBeGreaterThan(0)
    expect(seen.mutations).toBeGreaterThan(0)
  })
})
