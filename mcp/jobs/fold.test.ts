import { describe, expect, it } from 'vitest'
import type { PipelineRun } from '../../lib/pipeline/types'
import type { Deployment, DeploymentValidation } from '../../lib/storage/types'
import { createAddresses } from '../addresses'
import type { ApprovalRequest, ApprovalStatus } from '../approvals/service'
import {
  foldJob,
  isFinalJobStatus,
  JOB_STALE_MS,
  MERGE_CONFLICT_NEXT_ACTION,
  type FoldOptions,
  type JobLinked,
} from './fold'
import type { AgentJobKind, AgentJobRecord } from './service'

const NOW = Date.parse('2026-05-04T12:00:00.000Z')
const options: FoldOptions = { now: NOW, addresses: createAddresses('http://127.0.0.1:3000') }
const STOPPED = 'the OpenDeployer MCP process stopped; start the operation again'

function job(kind: AgentJobKind, patch: Partial<AgentJobRecord> = {}): AgentJobRecord {
  return {
    id: 'job_ABCDEFGHIJKL',
    kind,
    mode: 'cli',
    phase: 'tracking',
    ownerId: 'owner-1',
    heartbeatAt: NOW,
    cancelRequested: false,
    deploymentId: kind === 'validation' || kind === 'deployment' ? 'D1' : null,
    validationJobId: kind === 'validation' ? '0Af000000000001' : null,
    promotionId: kind === 'promotion' ? 'P1' : null,
    projectId: kind === 'promotion' ? 'proj1' : null,
    pipelineRunId: kind === 'promotion' ? 'R1' : null,
    approvalId: null,
    step: null,
    progress: null,
    storedStatus: 'running',
    result: null,
    errorCode: null,
    errorMessage: null,
    clientName: 'claude-code',
    clientVersion: '1.0.0',
    sessionId: null,
    createdAt: '2026-05-04T11:59:00.000Z',
    updatedAt: '2026-05-04T11:59:00.000Z',
    finishedAt: null,
    ...patch,
  }
}

function validation(patch: Partial<DeploymentValidation> = {}): DeploymentValidation {
  return {
    status: 'running',
    jobId: '0Af000000000001',
    testLevel: 'RunLocalTests',
    selectionHash: 'a'.repeat(64),
    quickDeployEligible: false,
    errors: [],
    testFailures: [],
    finishedAt: null,
    ...patch,
  }
}

function deployment(patch: Partial<Deployment> = {}): Deployment {
  return {
    id: 'D1',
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
    status: 'queued',
    changes: [],
    selectionHash: 'a'.repeat(64),
    deployJobId: null,
    progress: null,
    errors: [],
    testFailures: [],
    failureMessage: null,
    validation: validation({ status: 'succeeded' }),
    createdAt: '2026-05-04T11:00:00.000Z',
    startedAt: null,
    finishedAt: null,
    lastPolledAt: null,
    ...patch,
  } as Deployment
}

function approval(status: ApprovalStatus, patch: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    id: 'AP0001',
    kind: 'deployment',
    status,
    binding: {
      deploymentId: 'D1',
      selectionHash: 'a'.repeat(64),
      validationId: '0Af000000000001',
      targetEnvironmentId: 'prod',
      targetLabel: 'Production',
      testLevel: 'RunLocalTests',
    },
    bindingHash: 'h'.repeat(64),
    clientIdentity: { name: 'claude-code', version: '1.0.0' },
    agentJobId: 'job_ABCDEFGHIJKL',
    requestedAt: '2026-05-04T11:00:00.000Z',
    expiresAt: '2026-05-05T11:00:00.000Z',
    decidedAt: null,
    approverChannel: null,
    failureReasons: [],
    invalidatedBy: null,
    ...patch,
  }
}

function promotionApproval(status: ApprovalStatus): ApprovalRequest {
  const base = approval(status)
  return {
    ...base,
    kind: 'promotion',
    binding: { ...base.binding, promotion: { projectId: 'proj1', promotionId: 'P1', branchCommit: 'c'.repeat(40) } },
  }
}

function run(patch: Partial<PipelineRun> = {}): PipelineRun {
  return {
    id: 'R1',
    promotionId: 'P1',
    projectId: 'proj1',
    sourceStageId: 's1',
    destStageId: 's2',
    storyIds: ['US-0001', 'US-0002'],
    branch: 'promotion/int-1',
    mergeResults: [],
    deploymentId: null,
    validationResult: null,
    envMergeResult: null,
    status: 'running',
    startedAt: '2026-05-04T11:00:00.000Z',
    finishedAt: null,
    ...patch,
  }
}

const none: JobLinked = { deployment: null, approval: null, pipelineRun: null }
const linked = (patch: Partial<JobLinked>): JobLinked => ({ ...none, ...patch })
const stale = NOW - JOB_STALE_MS - 1

describe('foldJob: validation', () => {
  const record = job('validation')

  it.each([
    ['running', 'running'],
    ['succeeded', 'succeeded'],
    ['failed', 'failed'],
  ] as const)('maps validation %s to %s', (from, to) => {
    const folded = foldJob(record, linked({ deployment: deployment({ validation: validation({ status: from }) }) }), options)
    expect(folded.status).toBe(to)
  })

  it('reports a failed validation with an error and next action', () => {
    const d = deployment({ validation: validation({ status: 'failed' }) })
    const folded = foldJob(record, linked({ deployment: d }), options)
    expect(folded.error?.errorCode).toBe('cli_failed')
    expect(folded.nextAction).toBe(folded.error?.nextAction)
  })

  it('is canceled when a newer validation superseded it', () => {
    const d = deployment({ validation: validation({ status: 'running', jobId: '0Af000000000999' }) })
    expect(foldJob(record, linked({ deployment: d }), options)).toEqual({ status: 'canceled', error: null, nextAction: null })
  })

  it('stays running while the linked validation runs, even with a stale starting heartbeat', () => {
    const d = deployment({ validation: validation({ status: 'running' }) })
    expect(foldJob(job('validation', { phase: 'starting', heartbeatAt: stale }), linked({ deployment: d }), options).status).toBe(
      'running',
    )
  })

  it('is failed when a starting row with no CLI job yet has a stale heartbeat', () => {
    const r = job('validation', { phase: 'starting', validationJobId: null, heartbeatAt: stale })
    const folded = foldJob(r, linked({ deployment: deployment() }), options)
    expect(folded.status).toBe('failed')
    expect(folded.error?.errorCode).toBe('internal_error')
  })
})

describe('foldJob: deployment', () => {
  const record = job('deployment', { approvalId: 'AP0001' })

  it('is awaiting_approval while a pending approval is bound to the queued deployment', () => {
    const folded = foldJob(record, linked({ deployment: deployment(), approval: approval('pending') }), options)
    expect(folded.status).toBe('awaiting_approval')
    expect(folded.error).toBeNull()
    expect(folded.nextAction).toBe('ask the user to approve in OpenDeployer at http://127.0.0.1:3000/approvals/AP0001')
  })

  it.each([
    ['rejected', 'approval_rejected'],
    ['expired', 'approval_expired'],
    ['invalidated', 'approval_invalidated'],
  ] as const)('maps a %s approval to failed with %s', (status, code) => {
    const folded = foldJob(
      record,
      linked({ deployment: deployment(), approval: approval(status, { invalidatedBy: 'selection' }) }),
      options,
    )
    expect(folded.status).toBe('failed')
    expect(folded.error?.errorCode).toBe(code)
  })

  it("maps failed_to_start to the run gate's code", () => {
    const a = approval('failed_to_start', { failureReasons: ['target_busy'] })
    const folded = foldJob(record, linked({ deployment: deployment(), approval: a }), options)
    expect(folded.status).toBe('failed')
    expect(folded.error?.errorCode).toBe('target_busy')
  })

  it('maps a canceled approval to canceled', () => {
    expect(foldJob(record, linked({ deployment: deployment(), approval: approval('canceled') }), options).status).toBe('canceled')
  })

  it('is running for a queued deployment with no approval while the row is starting', () => {
    const r = job('deployment', { phase: 'starting' })
    expect(foldJob(r, linked({ deployment: deployment() }), options).status).toBe('running')
  })

  it('is failed when that starting row has a heartbeat older than 30 s', () => {
    const r = job('deployment', { phase: 'starting', heartbeatAt: stale })
    expect(foldJob(r, linked({ deployment: deployment() }), options).error?.errorCode).toBe('internal_error')
  })

  it.each(['running', 'succeeded', 'failed', 'canceled'] as const)('maps deployment %s to the same status', (status) => {
    expect(foldJob(record, linked({ deployment: deployment({ status }) }), options).status).toBe(status)
  })

  it('keeps a final deployment final for any heartbeat and approval', () => {
    const r = job('deployment', { phase: 'starting', heartbeatAt: stale })
    const folded = foldJob(r, linked({ deployment: deployment({ status: 'succeeded' }), approval: approval('pending') }), options)
    expect(folded.status).toBe('succeeded')
  })

  it('ignores an approval bound to another deployment', () => {
    const other = approval('pending', { binding: { ...approval('pending').binding, deploymentId: 'D2' } })
    const r = job('deployment', { phase: 'starting' })
    expect(foldJob(r, linked({ deployment: deployment(), approval: other }), options).status).toBe('running')
  })
})

describe('foldJob: promotion', () => {
  const record = job('promotion', { approvalId: 'AP0001' })

  it('is awaiting_approval while a pending approval is bound to the Promotion', () => {
    const folded = foldJob(record, linked({ pipelineRun: run(), approval: promotionApproval('pending') }), options)
    expect(folded.status).toBe('awaiting_approval')
  })

  it('maps running to running', () => {
    expect(foldJob(record, linked({ pipelineRun: run() }), options).status).toBe('running')
  })

  it('maps blocked to failed with merge_conflict and the retry next action (R14.9)', () => {
    const r = run({
      status: 'blocked',
      mergeResults: [
        { storyId: 'US-0001', result: 'merged' },
        { storyId: 'US-0002', result: 'conflict' },
      ],
    })
    const folded = foldJob(record, linked({ pipelineRun: r }), options)
    expect(folded.status).toBe('failed')
    expect(folded.error?.errorCode).toBe('merge_conflict')
    expect(folded.error?.nextAction).toBe(MERGE_CONFLICT_NEXT_ACTION)
    expect(folded.nextAction).toBe(MERGE_CONFLICT_NEXT_ACTION)
    expect(folded.error?.details?.stories).toEqual(['US-0002'])
  })

  it.each(['failed', 'succeeded', 'canceled'] as const)('maps run %s to the same status', (status) => {
    expect(foldJob(record, linked({ pipelineRun: run({ status }) }), options).status).toBe(status)
  })

  it('reports a run failed by a rejected approval as approval_rejected', () => {
    const folded = foldJob(record, linked({ pipelineRun: run({ status: 'failed' }), approval: promotionApproval('rejected') }), options)
    expect(folded.error?.errorCode).toBe('approval_rejected')
  })
})

describe.each(['retrieve', 'compare'] as const)('foldJob: %s', (kind) => {
  it.each(['running', 'succeeded', 'canceled'] as const)('returns the stored %s', (storedStatus) => {
    expect(foldJob(job(kind, { storedStatus }), none, options).status).toBe(storedStatus)
  })

  it('returns a stored failure with its code and message', () => {
    const folded = foldJob(job(kind, { storedStatus: 'failed', errorCode: 'cli_failed', errorMessage: 'boom' }), none, options)
    expect(folded.error).toMatchObject({ errorCode: 'cli_failed', message: 'boom' })
  })

  it('is failed with internal_error when a running row has a heartbeat older than 30 s', () => {
    const folded = foldJob(job(kind, { heartbeatAt: stale }), none, options)
    expect(folded.status).toBe('failed')
    expect(folded.error?.errorCode).toBe('internal_error')
    expect(folded.error?.message).toContain('the process running it stopped')
  })

  it('is still running at exactly 30 s', () => {
    expect(foldJob(job(kind, { heartbeatAt: NOW - JOB_STALE_MS }), none, options).status).toBe('running')
  })

  it('keeps a final row final for a stale heartbeat', () => {
    expect(foldJob(job(kind, { storedStatus: 'succeeded', heartbeatAt: stale }), none, options).status).toBe('succeeded')
  })

  it('reports a stdio-shutdown cancel with no error and its next action (R16.9)', () => {
    const folded = foldJob(job(kind, { storedStatus: 'canceled', errorMessage: STOPPED }), none, options)
    expect(folded).toEqual({ status: 'canceled', error: null, nextAction: STOPPED })
  })

  it('does not report canceled for a cancel that was only requested (R16.10)', () => {
    expect(foldJob(job(kind, { cancelRequested: true }), none, options).status).toBe('running')
  })
})

describe('isFinalJobStatus', () => {
  it('is true only for succeeded, failed, and canceled', () => {
    expect(['running', 'awaiting_approval', 'succeeded', 'failed', 'canceled'].map((s) => isFinalJobStatus(s as never))).toEqual([
      false,
      false,
      true,
      true,
      true,
    ])
  })
})
