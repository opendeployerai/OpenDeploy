// Feature: mcp-server, Property 38: Progress notifications are rate-limited, changed-only, and increasing
//
// For any sequence of timestamped job states observed during a wait with a
// progress token, at most one notification is sent in any 1,000 ms interval,
// a notification is sent only when the step or counts differ from the last
// one sent, and the `progress` values increase; with no progress token, none
// are sent.
//
// **Validates: Requirements 16.6**

import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import {
  createProgressReporter,
  progressFingerprint,
  PROGRESS_MIN_INTERVAL_MS,
  type ProgressNotification,
} from './progress'
import type { AgentJobView } from './service'

type JobInput = Pick<AgentJobView, 'step' | 'progress'>

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'.split('')
const alnum = (min: number, max: number) =>
  fc.array(fc.constantFrom(...ALNUM), { minLength: min, maxLength: max }).map((a) => a.join(''))

/** A secret the shared redaction patterns recognize, with the part that must never leak. */
const secretArb: fc.Arbitrary<{ text: string; leak: string }> = fc.oneof(
  alnum(24, 40).map((v) => ({ text: `Bearer ${v}`, leak: v })),
  alnum(24, 40).map((v) => ({ text: `Authorization: Bearer ${v}`, leak: v })),
  fc
    .tuple(alnum(43, 43))
    .map(([v]) => ({ text: `odmcp_${v}`, leak: `odmcp_${v}` })),
  fc
    .tuple(alnum(15, 15), alnum(40, 60))
    .map(([org, rest]) => ({ text: `00D${org}!${rest}`, leak: `00D${org}!${rest}` })),
)

const WORDS = ['Retrieving', 'metadata', 'Comparing', 'Deploying', 'step', 'tests', 'running']
const plainStepArb = fc
  .array(fc.constantFrom(...WORDS), { minLength: 1, maxLength: 3 })
  .map((w) => w.join(' '))

const stepArb: fc.Arbitrary<{ step: string | null; leaks: string[] }> = fc.oneof(
  fc.constant<{ step: string | null; leaks: string[] }>({ step: null, leaks: [] }),
  plainStepArb.map((s) => ({ step: s, leaks: [] })),
  fc
    .tuple(plainStepArb, secretArb, plainStepArb)
    .map(([a, s, b]) => ({ step: `${a} ${s.text} ${b}`, leaks: [s.leak] })),
)

const pairArb = fc.option(fc.tuple(fc.nat(5), fc.nat(5)) as fc.Arbitrary<[number, number]>, {
  nil: null,
})

const freshJobArb: fc.Arbitrary<{ job: JobInput; leaks: string[] }> = fc
  .record({
    step: stepArb,
    components: pairArb,
    tests: pairArb,
    done: fc.option(fc.nat(10), { nil: undefined }),
    total: fc.option(fc.option(fc.nat(10), { nil: null }), { nil: undefined }),
  })
  .map(({ step, components, tests, done, total }) => {
    const progress: JobInput['progress'] = { components, tests }
    if (done !== undefined) progress.done = done
    if (total !== undefined) progress.total = total
    return { job: { step: step.step, progress }, leaks: step.leaks }
  })

type Event = {
  advanceMs: number
  /** Reuse the previous job view unchanged instead of a fresh one. */
  repeat: boolean
  fresh: { job: JobInput; leaks: string[] }
  sendMode: 'ok' | 'throw' | 'reject'
}

const eventArb: fc.Arbitrary<Event> = fc.record({
  advanceMs: fc.oneof(
    fc.integer({ min: 0, max: 2_500 }),
    fc.constantFrom(0, PROGRESS_MIN_INTERVAL_MS - 1, PROGRESS_MIN_INTERVAL_MS),
  ),
  repeat: fc.boolean(),
  fresh: freshJobArb,
  sendMode: fc.constantFrom('ok', 'ok', 'throw', 'reject'),
})

const tokenArb = fc.option(fc.oneof(fc.string({ minLength: 1, maxLength: 8 }), fc.integer()), {
  nil: undefined,
})

describe('Property 38: progress notifications are rate-limited, changed-only, and increasing', () => {
  it('holds for any sequence of observed job views', async () => {
    await fc.assert(
      fc.asyncProperty(
        tokenArb,
        fc.boolean(),
        fc.integer({ min: 0, max: 1_000_000 }),
        fc.array(eventArb, { minLength: 1, maxLength: 40 }),
        async (token, nullToken, start, events) => {
          const progressToken = token === undefined && nullToken ? null : token
          let clock = start
          let mode: Event['sendMode'] = 'ok'
          const sent: Array<{ at: number; n: ProgressNotification }> = []
          const reporter = createProgressReporter({
            progressToken,
            now: () => clock,
            send: (n) => {
              sent.push({ at: clock, n })
              if (mode === 'throw') throw new Error('client gone')
              if (mode === 'reject') return Promise.reject(new Error('client gone'))
            },
          })

          let current: { job: JobInput; leaks: string[] } | null = null
          const reportedFingerprints: string[] = []
          const allLeaks: string[] = []
          for (const ev of events) {
            clock += ev.advanceMs
            mode = ev.sendMode
            if (!ev.repeat || current === null) current = ev.fresh
            allLeaks.push(...current.leaks)
            // A throwing or rejecting send never makes report throw.
            const didSend = await reporter.report(current.job)
            if (didSend) reportedFingerprints.push(progressFingerprint(current.job))
          }

          // No token: nothing is sent.
          if (progressToken === undefined || progressToken === null) {
            expect(sent).toHaveLength(0)
            expect(reportedFingerprints).toHaveLength(0)
            return
          }

          expect(sent).toHaveLength(reportedFingerprints.length)
          for (let i = 0; i < sent.length; i++) {
            const { at, n } = sent[i]
            expect(n.method).toBe('notifications/progress')
            expect(n.params.progressToken).toBe(progressToken)
            if (i > 0) {
              // Rate limit: any two sends are at least 1,000 ms apart.
              expect(at - sent[i - 1].at).toBeGreaterThanOrEqual(PROGRESS_MIN_INTERVAL_MS)
              // Changed only: each send differs from the previous send.
              expect(reportedFingerprints[i]).not.toBe(reportedFingerprints[i - 1])
              // Increasing progress.
              expect(n.params.progress).toBeGreaterThan(sent[i - 1].n.params.progress)
            }
            // No planted secret reaches the message.
            const message = n.params.message ?? ''
            for (const leak of allLeaks) expect(message).not.toContain(leak)
          }
        },
      ),
      { numRuns: 200 },
    )
  })
})
