/**
 * Property 37: `wait_for_job` never runs past its timeout and reports why it returned.
 *
 * **Validates: Requirements 16.3, 16.5, 16.8**
 *
 * A fake clock and sleep drive `AgentJobService.wait` over a generated job
 * timeline (one status change at a generated time, or none) and a generated
 * abort time. The wait polls at 0, 1 s, 2 s, ... capped at the clamped
 * timeout, so the expected outcome is the first poll that sees the abort or
 * the status change.
 */
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { approvalInput } from '../../lib/storage/agent-contract-harness'
import { MemoryStorage } from '../../lib/storage/memory'
import { createAddresses } from '../addresses'
import {
  createAgentJobService,
  WAIT_AGAIN_NEXT_ACTION,
  WAIT_MAX_S,
  WAIT_MIN_S,
  WAIT_POLL_MS,
  WaitAborted,
  waitTimeoutMs,
  type NewAgentJob,
} from './service'

const NOW = Date.parse('2026-05-04T12:00:00.000Z')
const JOB_ID = 'job_w'
const addresses = createAddresses('http://127.0.0.1:3000')
const MIN_MS = WAIT_MIN_S * 1_000
const MAX_MS = WAIT_MAX_S * 1_000

type Change =
  | { kind: 'final'; status: 'succeeded' | 'failed' | 'canceled'; at: number }
  | { kind: 'approval'; at: number }
  | { kind: 'never' }

type Timeout = { via: 'seconds'; seconds: number | undefined } | { via: 'ms'; ms: number | undefined }

const timeoutArb: fc.Arbitrary<Timeout> = fc.oneof(
  fc.record({
    via: fc.constant('seconds' as const),
    seconds: fc.oneof(
      fc.constant(undefined),
      fc.integer({ min: -20, max: 300 }),
      fc.double({ min: -5, max: 200, noNaN: true }),
      fc.constant(Number.NaN),
    ),
  }),
  fc.record({ via: fc.constant('ms' as const), ms: fc.oneof(fc.constant(undefined), fc.integer({ min: -5_000, max: 200_000 })) }),
)

const timeArb = fc.oneof(fc.integer({ min: 0, max: 130_000 }), fc.integer({ min: 0, max: 5_000 }))

const changeArb: fc.Arbitrary<Change> = fc.oneof(
  fc.record({ kind: fc.constant('final' as const), status: fc.constantFrom('succeeded' as const, 'failed' as const, 'canceled' as const), at: timeArb }),
  fc.record({ kind: fc.constant('approval' as const), at: timeArb }),
  fc.constant({ kind: 'never' as const }),
)

/** Abort time in ms after the start; 0 means aborted before the call. */
const abortArb = fc.option(timeArb, { nil: undefined })

function row(): NewAgentJob {
  return {
    id: JOB_ID,
    kind: 'deployment',
    mode: 'sample',
    phase: 'tracking',
    ownerId: 'owner-1',
    heartbeatAt: NOW + 3_600_000,
    cancelRequested: false,
    deploymentId: null,
    validationJobId: null,
    promotionId: null,
    projectId: null,
    pipelineRunId: null,
    approvalId: null,
    step: 'Deploying',
    progress: null,
    storedStatus: 'running',
    result: null,
    errorCode: null,
    errorMessage: null,
    clientName: null,
    clientVersion: null,
    sessionId: null,
    createdAt: new Date(NOW).toISOString(),
    finishedAt: null,
  }
}

/** The wait's poll times: 0, 1 s, 2 s, ... and finally the timeout itself. */
function pollTimes(timeoutMs: number): number[] {
  const polls: number[] = []
  for (let t = 0; t < timeoutMs; t += WAIT_POLL_MS) polls.push(t)
  polls.push(timeoutMs)
  return polls
}

describe('Property 37: wait_for_job never runs past its timeout and reports why it returned', () => {
  it('returns by the clamped timeout with the reason the timeline dictates; abort writes nothing', async () => {
    await fc.assert(
      fc.asyncProperty(timeoutArb, changeArb, abortArb, async (timeout, change, abortAt) => {
        const storage = new MemoryStorage()
        let clock = NOW
        const service = createAgentJobService({
          storage: () => storage,
          mode: () => 'sample',
          now: () => clock,
          addresses: () => addresses,
          ownerId: 'owner-1',
          stderr: () => undefined,
        })

        const dev = await storage.environments.create({ username: 'dev@x', alias: null, label: 'Dev', orgType: 'sandbox', instanceUrl: null, mode: 'sample' })
        const prod = await storage.environments.create({ username: 'prod@x', alias: null, label: 'Prod', orgType: 'production', instanceUrl: null, mode: 'sample' })
        const deployment = await storage.deployments.create({
          mode: 'sample', name: 'Release', sourceEnvId: dev.id, targetEnvId: prod.id, sourceUsername: 'dev@x', targetUsername: 'prod@x',
          sourceLabel: 'Dev', targetLabel: 'Prod', targetOrgType: 'production', selectionHash: 'h',
        })
        const approval = await storage.approvals.create(
          approvalInput(undefined, { binding: { ...approvalInput().binding, deploymentId: deployment.id }, agentJobId: JOB_ID }),
        )
        await storage.agentJobs.create(row())
        let lastWritten = await storage.agentJobs.get(JOB_ID)

        // The scripted change, applied once the fake clock reaches its time.
        let applied = false
        const applyDue = async () => {
          if (applied || change.kind === 'never' || clock - NOW < change.at) return
          applied = true
          if (change.kind === 'final') {
            await storage.agentJobs.update(JOB_ID, { phase: 'done', storedStatus: change.status, finishedAt: new Date(clock).toISOString() })
          } else {
            await storage.agentJobs.update(JOB_ID, { deploymentId: deployment.id, approvalId: approval.id })
          }
          lastWritten = await storage.agentJobs.get(JOB_ID)
        }

        const controller = new AbortController()
        const abortDue = () => {
          if (abortAt !== undefined && clock - NOW >= abortAt) controller.abort()
        }

        const requested = timeout.via === 'seconds' ? waitTimeoutMs(timeout.seconds) : timeout.ms
        const clampedMs = Math.min(MAX_MS, Math.max(MIN_MS, requested ?? 50_000))
        expect(clampedMs).toBeGreaterThanOrEqual(MIN_MS)
        expect(clampedMs).toBeLessThanOrEqual(MAX_MS)
        // The clamped timeout as the epoch clock can represent it (fractional seconds round there).
        const timeoutMs = NOW + clampedMs - NOW

        const sleeps: { ms: number; remaining: number }[] = []
        const sleep = async (ms: number) => {
          sleeps.push({ ms, remaining: timeoutMs - (clock - NOW) })
          clock += ms
          await applyDue()
          abortDue()
        }

        await applyDue()
        abortDue()
        const deploymentBefore = await storage.deployments.get(deployment.id)
        const approvalBefore = await storage.approvals.get(approval.id)

        // The model: the first poll that sees the abort, else the change, else the timeout.
        const polls = pollTimes(timeoutMs)
        const abortPoll = abortAt === undefined ? undefined : polls.find((p) => p >= abortAt)
        const changePoll = change.kind === 'never' ? undefined : polls.find((p) => p >= change.at)
        let expected: 'aborted' | 'settled' | 'awaiting_approval' | 'timeout'
        let expectedElapsed: number
        if (abortPoll !== undefined && (changePoll === undefined || abortPoll <= changePoll)) {
          expected = 'aborted'
          expectedElapsed = abortPoll
        } else if (changePoll !== undefined) {
          expected = change.kind === 'final' ? 'settled' : 'awaiting_approval'
          expectedElapsed = changePoll
        } else {
          expected = 'timeout'
          expectedElapsed = timeoutMs
        }

        const options = {
          ...(timeout.via === 'ms' && timeout.ms === undefined ? {} : { timeoutMs: requested }),
          signal: controller.signal,
          sleep,
        }
        let outcome: Awaited<ReturnType<typeof service.wait>> | WaitAborted
        try {
          outcome = await service.wait(JOB_ID, options)
        } catch (error) {
          if (!(error instanceof WaitAborted)) throw error
          outcome = error
        }

        const elapsed = clock - NOW
        // Never past the clamped timeout; each sleep is at most a poll and at most what is left.
        expect(elapsed).toBeLessThanOrEqual(timeoutMs)
        for (const s of sleeps) {
          expect(s.ms).toBeGreaterThan(0)
          expect(s.ms).toBeLessThanOrEqual(WAIT_POLL_MS)
          expect(s.ms).toBeLessThanOrEqual(s.remaining)
        }
        expect(elapsed).toBe(expectedElapsed)

        if (expected === 'aborted') {
          expect(outcome).toBeInstanceOf(WaitAborted)
        } else {
          expect(outcome).not.toBeInstanceOf(WaitAborted)
          const result = outcome as Exclude<typeof outcome, WaitAborted | null>
          expect(result).not.toBeNull()
          expect(result.reason).toBe(expected)
          expect(result.settled).toBe(expected === 'settled')
          if (expected === 'settled' && change.kind === 'final') {
            expect(result.job.status).toBe(change.status)
            expect(result.nextAction).toBe(result.job.nextAction)
          } else if (expected === 'awaiting_approval') {
            expect(result.job.status).toBe('awaiting_approval')
            expect(result.nextAction).toBe(`ask the user to approve in OpenDeployer at ${addresses.approval(approval.id)}`)
          } else {
            expect(result.job.status).toBe('running')
            expect(result.nextAction).toBe(WAIT_AGAIN_NEXT_ACTION)
          }
        }

        // The wait itself writes nothing: storage holds only what the script wrote.
        expect(await storage.agentJobs.get(JOB_ID)).toEqual(lastWritten)
        expect(await storage.deployments.get(deployment.id)).toEqual(deploymentBefore)
        expect(await storage.approvals.get(approval.id)).toEqual(approvalBefore)
      }),
      { numRuns: 150 },
    )
  })
})
