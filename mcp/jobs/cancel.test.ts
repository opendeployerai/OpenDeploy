// AgentJobService.cancel (R16.10, R6.13): one cancel per job kind through the
// same calls the screens make, and the view shows `canceled` only once a
// record says so.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { VALIDATION_CANCELED_MESSAGE } from '../../lib/deployment-types'
import type { CancelResult, CancelValidationResult } from '../../lib/deployments/service'
import type { PromotionStepResult } from '../../lib/pipeline/promotion-runner'
import { MemoryStorage } from '../../lib/storage/memory'
import { createAddresses } from '../addresses'
import {
  CANCEL_POLL_MS,
  CANCEL_WAIT_NEXT_ACTION,
  createAgentJobService,
  sameClientIdentity,
  START_RACE_MS,
  type AgentJobService,
  type JobRunOutcome,
  type NewAgentJob,
} from './service'

const NOW = Date.parse('2026-05-04T12:00:00.000Z')
const CLIENT = { name: 'claude-code', version: '1.2.3' }
const ctx = { session: { id: 'session-1', transport: 'stdio' as const, client: CLIENT } }
const addresses = createAddresses('http://127.0.0.1:3000')

let storage: MemoryStorage
let service: AgentJobService
let deploymentCancels: string[]
let deploymentResult: (id: string) => Promise<CancelResult>
let validationCancels: string[]
let validationResult: (id: string) => Promise<CancelValidationResult>
let promotionCancels: [string, string][]
let promotionResult: (projectId: string, promotionId: string) => Promise<PromotionStepResult>
let ids: number

beforeEach(() => {
  vi.useFakeTimers({ now: NOW })
  storage = new MemoryStorage()
  ids = 0
  deploymentCancels = []
  promotionCancels = []
  deploymentResult = async (id) => ({ ok: true, deployment: (await storage.deployments.get(id))! })
  validationCancels = []
  // What the deployment service's cancelValidation stores once the org accepts the cancel.
  validationResult = async (id) => {
    await storage.deployments.finishValidation(id, {
      status: 'failed',
      finishedAt: new Date(NOW).toISOString(),
      quickDeployEligible: false,
      errors: [{ component: '', type: '', fileName: '', line: null, column: null, problem: VALIDATION_CANCELED_MESSAGE }],
      testFailures: [],
    })
    return { ok: true, deployment: (await storage.deployments.get(id))! }
  }
  promotionResult = async () => {
    throw new Error('not expected')
  }
  service = createAgentJobService({
    storage: () => storage,
    mode: () => 'sample',
    now: () => Date.now(),
    addresses: () => addresses,
    ownerId: 'owner-1',
    newId: () => `job_${String(++ids).padStart(12, '0')}`,
    stderr: () => undefined,
    cancelDeployment: (id) => {
      deploymentCancels.push(id)
      return deploymentResult(id)
    },
    cancelValidation: (id) => {
      validationCancels.push(id)
      return validationResult(id)
    },
    cancelPromotion: (projectId, promotionId) => {
      promotionCancels.push([projectId, promotionId])
      return promotionResult(projectId, promotionId)
    },
  })
})

afterEach(() => {
  vi.useRealTimers()
})

function row(patch: Partial<NewAgentJob> & Pick<NewAgentJob, 'id' | 'kind'>): NewAgentJob {
  return {
    mode: 'sample',
    phase: 'tracking',
    ownerId: 'other-owner',
    heartbeatAt: NOW,
    cancelRequested: false,
    deploymentId: null,
    validationJobId: null,
    promotionId: null,
    projectId: null,
    pipelineRunId: null,
    approvalId: null,
    step: null,
    progress: null,
    storedStatus: 'running',
    result: null,
    errorCode: null,
    errorMessage: null,
    clientName: CLIENT.name,
    clientVersion: CLIENT.version,
    sessionId: 'session-1',
    createdAt: new Date(NOW).toISOString(),
    finishedAt: null,
    ...patch,
  }
}

async function deployment() {
  const dev = await storage.environments.create({ username: 'dev@x', alias: null, label: 'Dev', orgType: 'sandbox', instanceUrl: null, mode: 'sample' })
  const prod = await storage.environments.create({ username: 'prod@x', alias: null, label: 'Prod', orgType: 'production', instanceUrl: null, mode: 'sample' })
  const d = await storage.deployments.create({
    mode: 'sample', name: 'Release', sourceEnvId: dev.id, targetEnvId: prod.id, sourceUsername: 'dev@x', targetUsername: 'prod@x',
    sourceLabel: 'Dev', targetLabel: 'Prod', targetOrgType: 'production', selectionHash: 'h',
  })
  await storage.deployments.queue(d.id)
  return { ...d, prodId: prod.id }
}

async function pendingApproval(deploymentId: string, targetEnvironmentId: string, jobId: string, client = CLIENT) {
  return storage.approvals.create({
    kind: 'deployment',
    binding: {
      deploymentId,
      selectionHash: 'a'.repeat(64),
      validationId: '0Af000000000001',
      targetEnvironmentId,
      targetLabel: 'Prod',
      testLevel: 'RunLocalTests',
    },
    bindingHash: 'b'.repeat(64),
    clientIdentity: client,
    agentJobId: jobId,
    requestedAt: new Date(NOW).toISOString(),
    expiresAt: new Date(NOW + 24 * 3_600_000).toISOString(),
  })
}

describe('sameClientIdentity', () => {
  it('matches only two present, equal identities', () => {
    expect(sameClientIdentity(CLIENT, { ...CLIENT })).toBe(true)
    expect(sameClientIdentity(CLIENT, { name: 'claude-code', version: '1.2.4' })).toBe(false)
    expect(sameClientIdentity(null, null)).toBe(false)
    expect(sameClientIdentity(CLIENT, null)).toBe(false)
  })
})

describe('AgentJobService.cancel', () => {
  it('returns not_found for a missing job', async () => {
    expect(await service.cancel('job_missing', ctx)).toEqual({ ok: false, reason: 'not_found' })
  })

  it('returns a final job unchanged and asks nothing', async () => {
    await storage.agentJobs.create(row({ id: 'job_done', kind: 'retrieve', phase: 'done', storedStatus: 'succeeded' }))
    const before = await service.view('job_done')
    const outcome = await service.cancel('job_done', ctx)
    expect(outcome).toEqual({ ok: true, job: before, requested: false, nextAction: null })
    expect(await storage.agentJobs.get('job_done')).toMatchObject({ cancelRequested: false })
  })

  it('cancels a deployment job through the deployment service and stays running until the deployment says canceled', async () => {
    const d = await deployment()
    await storage.deployments.markRunning(d.id, new Date(NOW).toISOString())
    await storage.agentJobs.create(row({ id: 'job_dep', kind: 'deployment', deploymentId: d.id }))

    const outcome = await service.cancel('job_dep', ctx)
    expect(deploymentCancels).toEqual([d.id])
    expect(outcome).toMatchObject({ ok: true, requested: true, nextAction: CANCEL_WAIT_NEXT_ACTION, job: { status: 'running' } })

    await storage.deployments.finish(d.id, {
      status: 'canceled', finishedAt: new Date(NOW).toISOString(), steps: [], errors: [], testFailures: [], failureMessage: null,
    })
    expect((await service.view('job_dep'))?.status).toBe('canceled')
    // Idempotent once final: no second cancel call.
    expect(await service.cancel('job_dep', ctx)).toMatchObject({ ok: true, requested: false, job: { status: 'canceled' } })
    expect(deploymentCancels).toEqual([d.id])
  })

  it('cancels a validation job through the deployment service cancelValidation and the job shows canceled', async () => {
    const d = await deployment()
    await storage.deployments.startValidation(d.id, { testLevel: 'RunLocalTests', selectionHash: 'h' })
    await storage.deployments.recordJob(d.id, 'validation', '0Af1')
    await storage.agentJobs.create(row({ id: 'job_val', kind: 'validation', deploymentId: d.id, validationJobId: '0Af1' }))

    const outcome = await service.cancel('job_val', ctx)
    expect(validationCancels).toEqual([d.id])
    expect(deploymentCancels).toEqual([])
    expect(outcome).toMatchObject({ ok: true, requested: true, job: { status: 'canceled' } })
    // Idempotent once final: no second cancel call.
    expect(await service.cancel('job_val', ctx)).toMatchObject({ ok: true, requested: false, job: { status: 'canceled' } })
    expect(validationCancels).toEqual([d.id])
  })

  it('reports a refused validation cancel as cancel_failed', async () => {
    const d = await deployment()
    await storage.deployments.startValidation(d.id, { testLevel: 'RunLocalTests', selectionHash: 'h' })
    await storage.deployments.recordJob(d.id, 'validation', '0Af1')
    await storage.agentJobs.create(row({ id: 'job_val', kind: 'validation', deploymentId: d.id, validationJobId: '0Af1' }))
    validationResult = async () => ({ ok: false, reason: 'cli_error', error: { kind: 'command_failed', name: 'Error', message: 'org unreachable' }, message: 'org unreachable' })

    const outcome = await service.cancel('job_val', ctx)
    expect(outcome).toMatchObject({
      ok: false,
      reason: 'cancel_failed',
      job: { status: 'running' },
      failure: { from: 'service', failure: { reason: 'cli_error' }, deploymentId: d.id },
    })
  })

  it('withdraws a pending approval of the same Client_Identity and the job shows canceled', async () => {
    const d = await deployment()
    await storage.agentJobs.create(row({ id: 'job_appr', kind: 'deployment', deploymentId: d.id }))
    const approval = await pendingApproval(d.id, d.prodId, 'job_appr')
    expect((await service.view('job_appr'))?.status).toBe('awaiting_approval')

    const outcome = await service.cancel('job_appr', ctx)
    expect(deploymentCancels).toEqual([])
    expect(outcome).toMatchObject({ ok: true, requested: true, nextAction: null, job: { status: 'canceled' } })
    expect(await storage.approvals.get(approval.id)).toMatchObject({ status: 'canceled', decidedAt: new Date(NOW).toISOString() })
    const { items } = await storage.agentAudit.list({ kind: 'approval', limit: 10 })
    expect(items[0]).toMatchObject({
      approvalEvent: 'canceled',
      channel: 'agent',
      approvalId: approval.id,
      jobId: 'job_appr',
      clientName: CLIENT.name,
      sessionId: 'session-1',
      transport: 'stdio',
    })
    expect((await storage.deployments.get(d.id))?.status).toBe('queued')
  })

  it('leaves a pending approval of another client pending and points to the approval screen', async () => {
    const d = await deployment()
    await storage.agentJobs.create(row({ id: 'job_other', kind: 'deployment', deploymentId: d.id }))
    const approval = await pendingApproval(d.id, d.prodId, 'job_other', { name: 'cursor', version: '1.0.0' })

    const outcome = await service.cancel('job_other', ctx)
    expect(outcome).toMatchObject({ ok: true, requested: false, job: { status: 'awaiting_approval' } })
    if (!outcome.ok) throw new Error('unreachable')
    expect(outcome.nextAction).toContain(addresses.approval(approval.id))
    expect((await storage.approvals.get(approval.id))?.status).toBe('pending')
    expect(deploymentCancels).toEqual([])
  })

  it('cancels a promotion job through PromotionRunner.cancel', async () => {
    const project = await storage.projects.create({ mode: 'sample', label: 'P', root: '/tmp/p', defaultPackageDir: 'force-app' })
    const run = await storage.pipelineRuns.create({
      promotionId: 'P0001', projectId: project.id, sourceStageId: 's1', destStageId: 's2', storyIds: [], branch: 'promotion/P0001',
    })
    await storage.agentJobs.create(row({ id: 'job_prom', kind: 'promotion', pipelineRunId: run.id }))
    promotionResult = async () => {
      const canceled = await storage.pipelineRuns.update(run.id, { status: 'canceled', finishedAt: new Date(NOW).toISOString() })
      return { ok: true, promotion: {} as never, run: canceled }
    }

    const outcome = await service.cancel('job_prom', ctx)
    expect(promotionCancels).toEqual([[project.id, 'P0001']])
    expect(outcome).toMatchObject({ ok: true, requested: true, job: { status: 'canceled', promotionId: 'P0001' } })
  })

  it('refuses a promotion job that has not linked its promotion yet', async () => {
    await storage.agentJobs.create(row({ id: 'job_early', kind: 'promotion', phase: 'starting' }))
    const outcome = await service.cancel('job_early', ctx)
    expect(outcome).toMatchObject({ ok: false, reason: 'cancel_failed', failure: { from: 'service', failure: { reason: 'no_job' } } })
    expect(promotionCancels).toEqual([])
  })

  it('aborts a retrieve running in this process; the row says canceled once the run settles', async () => {
    const pending = service.start(
      { kind: 'retrieve', ctx },
      (job) =>
        new Promise<JobRunOutcome>((resolve) =>
          job.signal.addEventListener('abort', () => resolve({ ok: false, failure: { from: 'thrown', error: new Error('aborted') } })),
        ),
    )
    await vi.advanceTimersByTimeAsync(START_RACE_MS)
    const { job } = await pending
    const settled = service.local.get(job.id)!.settled

    const outcome = await service.cancel(job.id, ctx)
    expect(outcome).toMatchObject({ ok: true, requested: true })
    expect(service.local.get(job.id)?.controller.signal.aborted ?? true).toBe(true)
    await settled
    expect(await storage.agentJobs.get(job.id)).toMatchObject({ storedStatus: 'canceled', errorCode: null, cancelRequested: false })
    expect((await service.view(job.id))?.status).toBe('canceled')
  })

  it('sets cancelRequested for a compare owned by another process and keeps showing running', async () => {
    await storage.agentJobs.create(row({ id: 'job_cmp', kind: 'compare' }))
    const outcome = await service.cancel('job_cmp', ctx)
    expect(outcome).toMatchObject({ ok: true, requested: true, nextAction: CANCEL_WAIT_NEXT_ACTION, job: { status: 'running' } })
    expect(await storage.agentJobs.get('job_cmp')).toMatchObject({ cancelRequested: true, storedStatus: 'running' })
  })

  it('a local run polls cancelRequested every 2 s and aborts when another process asked', async () => {
    const pending = service.start(
      { kind: 'compare', ctx },
      (job) =>
        new Promise<JobRunOutcome>((resolve) =>
          job.signal.addEventListener('abort', () => resolve({ ok: false, failure: { from: 'thrown', error: new Error('aborted') } })),
        ),
    )
    await vi.advanceTimersByTimeAsync(START_RACE_MS)
    const { job } = await pending
    const local = service.local.get(job.id)!

    // Another process's cancel writes only the flag.
    await storage.agentJobs.update(job.id, { cancelRequested: true })
    await vi.advanceTimersByTimeAsync(CANCEL_POLL_MS)
    await local.settled
    expect(local.controller.signal.aborted).toBe(true)
    expect(await storage.agentJobs.get(job.id)).toMatchObject({ storedStatus: 'canceled', errorCode: null })
    expect(CANCEL_POLL_MS).toBe(2_000)
  })
})
