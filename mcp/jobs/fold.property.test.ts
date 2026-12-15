// Property 40: The job status fold is total, and final statuses are absorbing.
//
// **Validates: Requirements 16.2, 16.10, 7.4**
//
// Job records of every kind are generated with any phase, stored status,
// heartbeat age, and links drawn from small id pools, so linked records are
// sometimes bound to the job and sometimes to another deployment, Promotion,
// or approval. Linked deployments, approvals, and Pipeline_Runs take any
// status, or are absent. The test checks:
//
// - totality: `foldJob` never throws, returns one of the five job statuses,
//   sets `error` (with a known error code) exactly when the status is
//   `failed`, and returns a string or null next action (a string for
//   `failed` and `awaiting_approval`);
// - `awaiting_approval` only when a pending Approval_Request is bound to the
//   job's deployment or Promotion, and always when one is bound while the
//   linked record is present and not final;
// - a final linked record gives that final status, and a later `now`, another
//   heartbeat, or another approval does not change it.

import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { DeploymentStatus } from '../../lib/deployment-types'
import type { PipelineRun, PipelineRunStatus } from '../../lib/pipeline/types'
import type { Deployment, ValidationStatus } from '../../lib/storage/types'
import { createAddresses } from '../addresses'
import type { ApprovalInvalidation } from '../approvals/binding'
import type { ApprovalRequest, ApprovalStatus } from '../approvals/service'
import { ERROR_CODES, type ErrorCode } from '../errors'
import { foldJob, isFinalJobStatus, JOB_STALE_MS, type FoldOptions, type JobLinked } from './fold'
import type { AgentJobKind, AgentJobPhase, AgentJobRecord, AgentJobStatus, AgentJobStoredStatus } from './service'

const BASE = Date.parse('2026-05-04T12:00:00.000Z')
const addresses = createAddresses('http://127.0.0.1:3000')
const opts = (now: number): FoldOptions => ({ now, addresses })

const JOB_STATUSES: readonly AgentJobStatus[] = ['running', 'awaiting_approval', 'succeeded', 'failed', 'canceled']
const KINDS: AgentJobKind[] = ['retrieve', 'compare', 'validation', 'deployment', 'promotion']
const PHASES: AgentJobPhase[] = ['starting', 'tracking', 'done']
const STORED: AgentJobStoredStatus[] = ['running', 'succeeded', 'failed', 'canceled']
const DEPLOYMENT_STATUSES: DeploymentStatus[] = ['draft', 'queued', 'running', 'succeeded', 'failed', 'canceled']
const VALIDATION_STATUSES: ValidationStatus[] = ['none', 'running', 'succeeded', 'failed']
const RUN_STATUSES: PipelineRunStatus[] = ['running', 'blocked', 'failed', 'succeeded', 'canceled']
const APPROVAL_STATUSES: ApprovalStatus[] = [
  'pending',
  'approved',
  'consumed',
  'rejected',
  'expired',
  'invalidated',
  'canceled',
  'failed_to_start',
]
const INVALIDATIONS: ApprovalInvalidation[] = [
  'selection',
  'validation',
  'target',
  'test_level',
  'branch_commit',
  'deployment_gone',
]
const FAILURE_REASONS = ['target_busy', 'validation_required', 'source_removed', 'confirmation_mismatch', 'disk_full']

const errorCodeArb = fc.constantFrom<ErrorCode>(...ERROR_CODES)
const deploymentIdArb = fc.constantFrom('D1', 'D2')
const validationJobIdArb = fc.constantFrom('0Af000000000001', '0Af000000000002')
const promotionIdArb = fc.constantFrom('P1', 'P2')
const approvalIdArb = fc.constantFrom('AP0001', 'AP0002')
/** Heartbeat age in ms: around the 30 s boundary, well past it, and slightly in the future. */
const ageArb = fc.oneof(
  fc.integer({ min: -5_000, max: 120_000 }),
  fc.constantFrom(0, JOB_STALE_MS, JOB_STALE_MS + 1),
)

const recordArb: fc.Arbitrary<AgentJobRecord> = fc
  .record({
    kind: fc.constantFrom(...KINDS),
    phase: fc.constantFrom(...PHASES),
    storedStatus: fc.constantFrom(...STORED),
    cancelRequested: fc.boolean(),
    deploymentId: fc.option(deploymentIdArb, { nil: null }),
    validationJobId: fc.option(validationJobIdArb, { nil: null }),
    promotionId: fc.option(promotionIdArb, { nil: null }),
    pipelineRunId: fc.option(fc.constantFrom('R1', 'R2'), { nil: null }),
    approvalId: fc.option(approvalIdArb, { nil: null }),
    errorCode: fc.option(errorCodeArb, { nil: null }),
    errorMessage: fc.option(fc.constantFrom('boom', 'the OpenDeployer MCP process stopped; start the operation again'), {
      nil: null,
    }),
    age: ageArb,
  })
  .map(({ age, ...r }) => ({
    id: 'job_ABCDEFGHIJKL',
    mode: 'cli',
    ownerId: 'owner-1',
    heartbeatAt: BASE - age,
    projectId: r.promotionId === null ? null : 'proj1',
    step: null,
    progress: null,
    result: null,
    clientName: 'claude-code',
    clientVersion: '1.0.0',
    sessionId: null,
    createdAt: '2026-05-04T11:59:00.000Z',
    updatedAt: '2026-05-04T11:59:00.000Z',
    finishedAt: null,
    ...r,
  }))

const deploymentArb: fc.Arbitrary<Deployment> = fc
  .record({
    id: deploymentIdArb,
    status: fc.constantFrom(...DEPLOYMENT_STATUSES),
    validationStatus: fc.constantFrom(...VALIDATION_STATUSES),
    validationJobId: fc.option(validationJobIdArb, { nil: null }),
    failureMessage: fc.option(fc.constant('the org rejected the package'), { nil: null }),
  })
  .map(
    (d) =>
      ({
        id: d.id,
        mode: 'cli',
        name: 'Release 1',
        source: { kind: 'org' },
        sourceEnvId: 'dev',
        targetEnvId: 'prod',
        sourceUsername: 'dev@example.com',
        targetUsername: 'prod@example.com',
        sourceLabel: 'Dev',
        targetLabel: 'Production',
        targetOrgType: 'production',
        status: d.status,
        changes: [],
        selectionHash: 'a'.repeat(64),
        deployJobId: null,
        progress: null,
        errors: [],
        testFailures: [],
        failureMessage: d.failureMessage,
        validation: {
          status: d.validationStatus,
          jobId: d.validationJobId,
          testLevel: 'RunLocalTests',
          selectionHash: 'a'.repeat(64),
          quickDeployEligible: false,
          errors: [],
          testFailures: [],
          finishedAt: null,
        },
        createdAt: '2026-05-04T11:00:00.000Z',
        startedAt: null,
        finishedAt: null,
        lastPolledAt: null,
      }) as Deployment,
  )

const approvalArb: fc.Arbitrary<ApprovalRequest> = fc
  .record({
    id: approvalIdArb,
    kind: fc.constantFrom<ApprovalRequest['kind']>('deployment', 'promotion'),
    status: fc.constantFrom(...APPROVAL_STATUSES),
    deploymentId: deploymentIdArb,
    promotion: fc.oneof(
      fc.constant(undefined),
      fc.constant(null),
      promotionIdArb.map((promotionId) => ({ projectId: 'proj1', promotionId, branchCommit: 'c'.repeat(40) })),
    ),
    failureReasons: fc.subarray(FAILURE_REASONS),
    invalidatedBy: fc.option(fc.constantFrom(...INVALIDATIONS), { nil: null }),
  })
  .map((a) => {
    const binding = {
      deploymentId: a.deploymentId,
      selectionHash: 'a'.repeat(64),
      validationId: '0Af000000000001',
      targetEnvironmentId: 'prod',
      targetLabel: 'Production',
      testLevel: 'RunLocalTests',
      ...(a.promotion === undefined ? {} : { promotion: a.promotion }),
    } as ApprovalRequest['binding']
    return {
      id: a.id,
      kind: a.kind,
      status: a.status,
      binding,
      bindingHash: 'h'.repeat(64),
      clientIdentity: { name: 'claude-code', version: '1.0.0' },
      agentJobId: 'job_ABCDEFGHIJKL',
      requestedAt: '2026-05-04T11:00:00.000Z',
      expiresAt: '2026-05-05T11:00:00.000Z',
      decidedAt: null,
      approverChannel: null,
      failureReasons: a.failureReasons,
      invalidatedBy: a.invalidatedBy,
    }
  })

const runArb: fc.Arbitrary<PipelineRun> = fc
  .record({
    id: fc.constantFrom('R1', 'R2'),
    promotionId: promotionIdArb,
    status: fc.constantFrom(...RUN_STATUSES),
    conflicted: fc.subarray(['US-0001', 'US-0002']),
    deploymentId: fc.option(deploymentIdArb, { nil: null }),
  })
  .map((r) => ({
    id: r.id,
    promotionId: r.promotionId,
    projectId: 'proj1',
    sourceStageId: 's1',
    destStageId: 's2',
    storyIds: ['US-0001', 'US-0002'],
    branch: 'promotion/int-1',
    mergeResults: ['US-0001', 'US-0002'].map((storyId) => ({
      storyId,
      result: r.conflicted.includes(storyId) ? ('conflict' as const) : ('merged' as const),
    })),
    deploymentId: r.deploymentId,
    validationResult: null,
    envMergeResult: null,
    status: r.status,
    startedAt: '2026-05-04T11:00:00.000Z',
    finishedAt: null,
  }))

const linkedArb: fc.Arbitrary<JobLinked> = fc.record({
  deployment: fc.option(deploymentArb, { nil: null }),
  approval: fc.option(approvalArb, { nil: null }),
  pipelineRun: fc.option(runArb, { nil: null }),
})

const nowArb = fc.integer({ min: BASE - 10_000, max: BASE + 10 * 60_000 })

// --- Independent oracle -------------------------------------------------------

/** A pending Approval_Request bound to this job's deployment or Promotion (and to its approval id, when set). */
function hasBoundPending(record: AgentJobRecord, approval: ApprovalRequest | null): boolean {
  if (!approval || approval.status !== 'pending') return false
  if (record.approvalId !== null && approval.id !== record.approvalId) return false
  if (record.kind === 'deployment') {
    return approval.kind === 'deployment' && approval.binding.deploymentId === record.deploymentId
  }
  if (record.kind === 'promotion') {
    return approval.kind === 'promotion' && approval.binding.promotion?.promotionId === record.promotionId
  }
  return false
}

type FinalStatus = Extract<AgentJobStatus, 'succeeded' | 'failed' | 'canceled'>

/** The final status the linked record (or, for retrieve and compare, the row) dictates; null when it is not final. */
function finalFromLinked(record: AgentJobRecord, linked: JobLinked): FinalStatus | null {
  switch (record.kind) {
    case 'retrieve':
    case 'compare':
      return record.storedStatus === 'running' ? null : record.storedStatus
    case 'deployment': {
      const s = linked.deployment?.status
      return s === 'succeeded' || s === 'failed' || s === 'canceled' ? s : null
    }
    case 'validation': {
      const d = linked.deployment
      if (!d || record.validationJobId === null) return null
      if (d.validation.jobId !== record.validationJobId) return 'canceled' // superseded
      const s = d.validation.status
      if (s === 'none') return 'canceled'
      return s === 'succeeded' || s === 'failed' ? s : null
    }
    case 'promotion': {
      const s = linked.pipelineRun?.status
      if (s === 'blocked') return 'failed'
      return s === 'succeeded' || s === 'failed' || s === 'canceled' ? s : null
    }
  }
}

/** The linked record is present and not final, so a bound pending approval must show. */
function awaitingExpected(record: AgentJobRecord, linked: JobLinked): boolean {
  if (!hasBoundPending(record, linked.approval)) return false
  if (record.kind === 'deployment') {
    const s = linked.deployment?.status
    return s !== undefined && s !== 'succeeded' && s !== 'failed' && s !== 'canceled'
  }
  if (record.kind === 'promotion') return linked.pipelineRun === null || linked.pipelineRun.status === 'running'
  return false
}

const CODES: ReadonlySet<string> = new Set(ERROR_CODES)

describe('Property 40: the job status fold is total, and final statuses are absorbing', () => {
  it('returns exactly one well-formed status for any record and linked state', () => {
    fc.assert(
      fc.property(recordArb, linkedArb, nowArb, (record, linked, now) => {
        const folded = foldJob(record, linked, opts(now))
        expect(JOB_STATUSES).toContain(folded.status)
        if (folded.status === 'failed') {
          expect(folded.error).not.toBeNull()
          expect(CODES.has(folded.error!.errorCode)).toBe(true)
          expect(typeof folded.error!.message).toBe('string')
          expect(typeof folded.nextAction).toBe('string')
          expect(folded.nextAction).toBe(folded.error!.nextAction)
        } else {
          expect(folded.error).toBeNull()
        }
        if (folded.status === 'awaiting_approval') expect(typeof folded.nextAction).toBe('string')
        expect(folded.nextAction === null || typeof folded.nextAction === 'string').toBe(true)
      }),
      { numRuns: 500 },
    )
  })

  it('is awaiting_approval only with a pending bound approval, and always with one while the linked record is not final', () => {
    fc.assert(
      fc.property(recordArb, linkedArb, nowArb, (record, linked, now) => {
        const status = foldJob(record, linked, opts(now)).status
        if (status === 'awaiting_approval') expect(hasBoundPending(record, linked.approval)).toBe(true)
        if (awaitingExpected(record, linked)) expect(status).toBe('awaiting_approval')
      }),
      { numRuns: 500 },
    )
  })

  it('gives the final status of a final linked record, unchanged by later time, heartbeat, or approval', () => {
    fc.assert(
      fc.property(
        recordArb,
        linkedArb,
        nowArb,
        fc.integer({ min: 0, max: 24 * 60 * 60_000 }),
        ageArb,
        fc.option(approvalArb, { nil: null }),
        (record, linked, now, advance, newAge, otherApproval) => {
          const expected = finalFromLinked(record, linked)
          fc.pre(expected !== null)
          const first = foldJob(record, linked, opts(now))
          expect(first.status).toBe(expected)
          expect(isFinalJobStatus(first.status)).toBe(true)

          // Later time and another heartbeat: the whole result stays the same.
          const later = now + advance
          const reheartbeat = { ...record, heartbeatAt: later - newAge }
          expect(foldJob(record, linked, opts(later))).toEqual(first)
          expect(foldJob(reheartbeat, linked, opts(later))).toEqual(first)

          // Another approval (pending, bound or not): the status stays final and the same.
          expect(foldJob(reheartbeat, { ...linked, approval: otherApproval }, opts(later)).status).toBe(expected)
        },
      ),
      { numRuns: 300 },
    )
  })
})
