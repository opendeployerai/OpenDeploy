// Property 39: A job id is returned within 5 seconds whatever the operation's duration.
//
// **Validates: Requirements 16.1**
//
// Runs of every job kind are generated with a duration on the fake clock from
// 0 ms to several hours (or never settling) and an outcome (success with a
// result, a typed failure, or a thrown error). The test checks:
//
// - `start` resolves no later than START_RACE_MS (4,000 ms, under 5 s) of fake time;
// - a row exists with the returned job id;
// - `settledEarly` is true exactly when the run settled before the race timer,
//   and a late run is returned as `running` with the row still `running`;
// - the outcome stored on that same row matches the run's outcome once it settles.
//
// The heartbeat interval is replaced by a no-op so hours of fake time advance
// without thousands of heartbeat ticks; the heartbeat is not part of this property.
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryStorage } from '../../lib/storage/memory'
import { createAddresses } from '../addresses'
import { createAgentJobService, LOCAL_JOB_KINDS, START_RACE_MS, type AgentJobKind, type JobRunOutcome } from './service'

const NOW = Date.parse('2026-05-04T12:00:00.000Z')
const ctx = { session: { id: 'session-1', client: { name: 'claude-code', version: '1.2.3' } } }
const addresses = createAddresses('http://127.0.0.1:3000')
const HOUR = 3_600_000

type Outcome = { type: 'success'; files: number } | { type: 'failure' } | { type: 'throw' }

const kindArb = fc.constantFrom<AgentJobKind>('retrieve', 'compare', 'validation', 'deployment', 'promotion')
const outcomeArb: fc.Arbitrary<Outcome> = fc.oneof(
  fc.record({ type: fc.constant('success' as const), files: fc.nat({ max: 1000 }) }),
  fc.constant({ type: 'failure' as const }),
  fc.constant({ type: 'throw' as const }),
)
// Exactly START_RACE_MS is excluded: both timers fire at the same instant and the
// property only fixes the outcome on either side of the window.
const durationArb: fc.Arbitrary<number | 'never'> = fc.oneof(
  fc.constant(0),
  fc.integer({ min: 1, max: START_RACE_MS - 1 }),
  fc.integer({ min: START_RACE_MS + 1, max: 60_000 }),
  fc.integer({ min: START_RACE_MS + 1, max: 6 * HOUR }),
  fc.constant('never' as const),
)

function settle(outcome: Outcome): JobRunOutcome {
  if (outcome.type === 'throw') throw new Error('boom')
  if (outcome.type === 'failure') return { ok: false, failure: { from: 'approval', result: { reason: 'validation_required' } } }
  return { ok: true, result: { files: outcome.files } }
}

/** A run that settles after `duration` ms of fake time, or never. */
function runFor(duration: number | 'never', outcome: Outcome): () => Promise<JobRunOutcome> {
  if (duration === 'never') return () => new Promise<JobRunOutcome>(() => undefined)
  if (duration === 0) return async () => settle(outcome)
  return () => new Promise<JobRunOutcome>((resolve, reject) => {
    setTimeout(() => {
      try {
        resolve(settle(outcome))
      } catch (error) {
        reject(error)
      }
    }, duration)
  })
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('Property 39: start returns a job id within the start window (R16.1)', () => {
  it('resolves within START_RACE_MS, settledEarly iff the run beat the window, and records the outcome on the same row', async () => {
    await fc.assert(
      fc.asyncProperty(kindArb, durationArb, outcomeArb, async (kind, duration, outcome) => {
        vi.setSystemTime(NOW)
        const storage = new MemoryStorage()
        let ids = 0
        const service = createAgentJobService({
          storage: () => storage,
          mode: () => 'sample',
          now: () => Date.now(),
          addresses: () => addresses,
          ownerId: 'owner-1',
          newId: () => `job_${String(++ids).padStart(12, '0')}`,
          setInterval: () => null,
          clearInterval: () => undefined,
          stderr: () => undefined,
        })

        const t0 = Date.now()
        let resolvedAt: number | null = null
        const pending = service.start({ kind, ctx }, runFor(duration, outcome)).then((started) => {
          resolvedAt = Date.now()
          return started
        })
        await vi.advanceTimersByTimeAsync(START_RACE_MS)
        expect(resolvedAt).not.toBeNull()
        expect(resolvedAt! - t0).toBeLessThanOrEqual(START_RACE_MS)
        expect(START_RACE_MS).toBeLessThan(5_000)
        const started = await pending

        const id = started.job.id
        expect(id).toBe('job_000000000001')
        const row = await storage.agentJobs.get(id)
        expect(row).not.toBeNull()
        expect(row!.kind).toBe(kind)

        const early = duration !== 'never' && duration < START_RACE_MS
        expect(started.settledEarly).toBe(early)

        if (!started.settledEarly) {
          expect(started.job.status).toBe('running')
          expect(row!.storedStatus).toBe('running')
          expect(row!.phase).toBe('starting')
          if (duration === 'never') return
          const local = service.local.get(id)
          expect(local).toBeDefined()
          await vi.advanceTimersByTimeAsync(duration - START_RACE_MS)
          await local!.settled
        } else {
          const expectedOk = outcome.type === 'success'
          expect(started.outcome.ok).toBe(expectedOk)
        }

        // The eventual outcome is stored on the same row.
        expect(service.local.get(id)).toBeUndefined()
        const final = await storage.agentJobs.get(id)
        expect(final!.id).toBe(id)
        if (outcome.type === 'success') {
          if (LOCAL_JOB_KINDS.has(kind)) {
            expect(final).toMatchObject({ phase: 'done', storedStatus: 'succeeded', result: { files: outcome.files } })
            expect(final!.finishedAt).not.toBeNull()
          } else {
            // A linked job hands off to its record; the row moves to tracking.
            expect(final).toMatchObject({ phase: 'tracking', storedStatus: 'running', errorCode: null })
          }
        } else {
          expect(final).toMatchObject({
            phase: 'done',
            storedStatus: 'failed',
            errorCode: outcome.type === 'failure' ? 'validation_required' : 'internal_error',
          })
          expect(final!.finishedAt).not.toBeNull()
        }
      }),
      { numRuns: 150 },
    )
  })
})
