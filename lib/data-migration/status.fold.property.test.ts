/**
 * Property 15: Run status fold.
 *
 * **Validates: Requirements 10.5**
 *
 * For all generated lists of Run_Step outcomes, `foldRunStatus` returns
 * `failed` exactly when some step failed to run. Otherwise it returns
 * `partially_succeeded` exactly when some step has failed or unprocessed rows.
 * Otherwise it returns `succeeded`.
 */
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { foldRunStatus, type FoldableStep } from './status'
import type { StepCounts, StepStatus } from './types'

const RUNS = { numRuns: 300 }

/** Step statuses, weighted so that lists without a failed step are common. */
const stepStatus: fc.Arbitrary<StepStatus> = fc.oneof(
  { weight: 6, arbitrary: fc.constantFrom<StepStatus>('succeeded', 'skipped', 'pending', 'running') },
  { weight: 1, arbitrary: fc.constant<StepStatus>('failed') },
)

/** A row count that is often absent or zero, so all three outcomes occur. */
const rowCount = fc.oneof(
  { weight: 4, arbitrary: fc.constant(undefined) },
  { weight: 4, arbitrary: fc.constant(0) },
  { weight: 1, arbitrary: fc.integer({ min: 1, max: 10_000 }) },
)

const counts: fc.Arbitrary<StepCounts> = fc
  .record({
    exported: fc.option(fc.nat(10_000), { nil: undefined }),
    processed: fc.option(fc.nat(10_000), { nil: undefined }),
    succeeded: fc.option(fc.nat(10_000), { nil: undefined }),
    failed: rowCount,
    unprocessed: rowCount,
    unmapped: fc.option(fc.nat(10_000), { nil: undefined }),
  })
  .map((c) => {
    // Drop undefined keys so absent counts are really absent.
    const out: StepCounts = {}
    for (const [k, v] of Object.entries(c)) if (v !== undefined) (out as Record<string, number>)[k] = v
    return out
  })

const step: fc.Arbitrary<FoldableStep> = fc.record({ status: stepStatus, counts })

/** The fold as stated in R10.5, written independently of the implementation. */
function expected(steps: readonly FoldableStep[]): 'succeeded' | 'partially_succeeded' | 'failed' {
  if (steps.some((s) => s.status === 'failed')) return 'failed'
  if (steps.some((s) => (s.counts.failed ?? 0) > 0 || (s.counts.unprocessed ?? 0) > 0)) return 'partially_succeeded'
  return 'succeeded'
}

describe('Property 15: Run status fold', () => {
  it('matches the reference fold for every list of steps', () => {
    fc.assert(
      fc.property(fc.array(step, { maxLength: 12 }), (steps) => {
        expect(foldRunStatus(steps)).toBe(expected(steps))
      }),
      RUNS,
    )
  })

  it('does not depend on step order', () => {
    fc.assert(
      fc.property(
        fc.array(step, { maxLength: 12 }).chain((steps) => fc.tuple(fc.constant(steps), fc.shuffledSubarray(steps, { minLength: steps.length, maxLength: steps.length }))),
        ([steps, shuffled]) => {
          expect(foldRunStatus(shuffled)).toBe(foldRunStatus(steps))
        },
      ),
      RUNS,
    )
  })

  it('accepts any iterable, not only arrays', () => {
    fc.assert(
      fc.property(fc.array(step, { maxLength: 12 }), (steps) => {
        function* gen() {
          yield* steps
        }
        expect(foldRunStatus(gen())).toBe(expected(steps))
      }),
      RUNS,
    )
  })
})
