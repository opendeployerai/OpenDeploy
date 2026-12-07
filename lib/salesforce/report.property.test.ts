import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { DEPLOY_STEPS } from '../deployment-types'
import type { DeployReport, DeployReportStatus } from './gateway'
import { mapReport, type ReportOutcome } from './report'

// Feature: salesforce-cli-integration, Property 15
// Deploy reports map to consistent progress and outcomes.
// **Validates: Requirements 10.5, 10.6, 10.9**

const STATUSES: DeployReportStatus[] = [
  'Pending',
  'InProgress',
  'Canceling',
  'Succeeded',
  'SucceededPartial',
  'Failed',
  'Canceled',
]

const EXPECTED_OUTCOME: Record<DeployReportStatus, ReportOutcome> = {
  Pending: 'running',
  InProgress: 'running',
  Canceling: 'running',
  Succeeded: 'succeeded',
  SucceededPartial: 'failed',
  Failed: 'failed',
  Canceled: 'canceled',
}

/**
 * Counts from the CLI are untrusted: mostly small integers so reports reach
 * every step, plus negatives, fractions, huge values, NaN, and infinities.
 */
const anyCount = fc.oneof(
  { weight: 6, arbitrary: fc.integer({ min: 0, max: 20 }) },
  { weight: 2, arbitrary: fc.integer({ min: -1_000_000, max: 1_000_000 }) },
  { weight: 1, arbitrary: fc.double({ min: -1e6, max: 1e6 }) },
  { weight: 1, arbitrary: fc.constantFrom(Number.NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER) },
)

const reportArb: fc.Arbitrary<DeployReport> = fc.record({
  status: fc.constantFrom(...STATUSES),
  numberComponentsTotal: anyCount,
  numberComponentsDeployed: anyCount,
  numberComponentErrors: anyCount,
  numberTestsTotal: anyCount,
  numberTestsCompleted: anyCount,
  numberTestErrors: anyCount,
  checkOnly: fc.boolean(),
  componentFailures: fc.constant([]),
  testFailures: fc.constant([]),
})

/** The state a step at the "current" position takes for a given outcome. */
const CURRENT_STATE: Record<ReportOutcome, string | null> = {
  running: 'active',
  failed: 'failed',
  canceled: 'canceled',
  succeeded: null,
}

describe('Property 15: deploy reports map to consistent progress and outcomes', () => {
  it('returns four ordered steps, a consistent current step, the right outcome, and clamped counts', () => {
    fc.assert(
      fc.property(reportArb, (report) => {
        const mapped = mapReport(report)

        // Outcome mapping.
        expect(mapped.outcome).toBe(EXPECTED_OUTCOME[report.status])

        // Exactly the four DEPLOY_STEPS, in order.
        expect(mapped.steps).toHaveLength(DEPLOY_STEPS.length)
        mapped.steps.forEach((step, index) => {
          expect(step.label.startsWith(DEPLOY_STEPS[index])).toBe(true)
        })

        const states = mapped.steps.map((s) => s.state)
        expect(states.filter((s) => s === 'active').length).toBeLessThanOrEqual(1)

        const currentIndexes = states
          .map((s, i) => (s === 'done' || s === 'pending' ? -1 : i))
          .filter((i) => i >= 0)
        const expectedCurrent = CURRENT_STATE[mapped.outcome]

        if (expectedCurrent === null) {
          // Succeeded: every step done.
          expect(states.every((s) => s === 'done')).toBe(true)
        } else {
          // Exactly one active/stopped step, matching the outcome.
          expect(currentIndexes).toHaveLength(1)
          const k = currentIndexes[0]
          expect(states[k]).toBe(expectedCurrent)
          states.forEach((s, i) => {
            if (i < k) expect(s).toBe('done')
            if (i > k) expect(s).toBe('pending')
          })
        }

        // Counts shown in labels never exceed their totals and are never negative.
        for (const step of mapped.steps) {
          const match = /\((-?[^/()]+)\/(-?[^/()]+)\)$/.exec(step.label)
          if (!match) continue
          const shown = Number(match[1])
          const total = Number(match[2])
          expect(Number.isInteger(shown)).toBe(true)
          expect(Number.isInteger(total)).toBe(true)
          expect(shown).toBeGreaterThanOrEqual(0)
          expect(total).toBeGreaterThan(0)
          expect(shown).toBeLessThanOrEqual(total)
        }
      }),
      { numRuns: 200 },
    )
  })
})
