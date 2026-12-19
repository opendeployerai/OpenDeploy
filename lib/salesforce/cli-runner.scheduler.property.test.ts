import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { MAX_BATCH_SF, MAX_CONCURRENT_SF, nextToStart, type CommandClass, type SchedulerState } from './cli-runner'

// Feature: org-metadata-cache, Property 9
// CLI scheduler invariants.
// **Validates: Requirements 6.2, 6.3, 6.6**

/**
 * Model events. A completion picks a running command of the given class; it is
 * a no-op when none of that class is running, so any generated sequence is valid.
 */
type Event = { kind: 'submit'; cls: CommandClass } | { kind: 'complete'; cls: CommandClass }

const commandClass = fc.constantFrom<CommandClass>('interactive', 'batch')
const event: fc.Arbitrary<Event> = fc.oneof(
  commandClass.map((cls) => ({ kind: 'submit' as const, cls })),
  commandClass.map((cls) => ({ kind: 'complete' as const, cls })),
)

function checkCaps(s: SchedulerState): void {
  expect(s.running).toBeLessThanOrEqual(MAX_CONCURRENT_SF)
  expect(s.runningBatch).toBeLessThanOrEqual(MAX_BATCH_SF)
  expect(s.runningBatch).toBeGreaterThanOrEqual(0)
  expect(s.runningBatch).toBeLessThanOrEqual(s.running)
}

/** Applies nextToStart until it returns null, checking each decision. */
function pump(s: SchedulerState): void {
  // Each start consumes a waiter, so the loop is bounded by the queue sizes.
  const bound = s.waitingInteractive + s.waitingBatch + 1
  for (let i = 0; ; i++) {
    expect(i).toBeLessThanOrEqual(bound)
    const next = nextToStart({ ...s })
    if (next === null) break
    if (next === 'interactive') {
      expect(s.waitingInteractive).toBeGreaterThan(0)
      s.waitingInteractive--
    } else {
      // A batch command never starts while an interactive one waits (R6.6).
      expect(s.waitingInteractive).toBe(0)
      expect(s.waitingBatch).toBeGreaterThan(0)
      s.waitingBatch--
      s.runningBatch++
    }
    s.running++
    checkCaps(s)
  }
  // No free slot is left unused while a startable command waits.
  if (s.running < MAX_CONCURRENT_SF) {
    expect(s.waitingInteractive).toBe(0)
    if (s.runningBatch < MAX_BATCH_SF) expect(s.waitingBatch).toBe(0)
  }
}

describe('Property 9: CLI scheduler invariants', () => {
  it('never exceeds the caps, prefers interactive, and fills free slots', () => {
    fc.assert(
      fc.property(fc.array(event, { maxLength: 60 }), (events) => {
        const s: SchedulerState = { running: 0, runningBatch: 0, waitingInteractive: 0, waitingBatch: 0 }
        for (const e of events) {
          if (e.kind === 'submit') {
            if (e.cls === 'interactive') s.waitingInteractive++
            else s.waitingBatch++
          } else if (e.cls === 'batch') {
            if (s.runningBatch === 0) continue
            s.runningBatch--
            s.running--
          } else {
            if (s.running - s.runningBatch === 0) continue
            s.running--
          }
          pump(s)
          checkCaps(s)
        }
      }),
      { numRuns: 200 },
    )
  })
})
