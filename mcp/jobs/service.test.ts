import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryStorage } from '../../lib/storage/memory'
import type { OrgSourceMode } from '../../lib/storage/types'
import { createAddresses } from '../addresses'
import { JOB_STALE_MS } from './fold'
import {
  createAgentJobService,
  JOB_HEARTBEAT_MS,
  newJobId,
  START_RACE_MS,
  type AgentJobRecord,
  type AgentJobService,
  type JobRunOutcome,
  type NewAgentJob,
} from './service'
import { JOB_SWEEP_DUTY, JOB_SWEEP_MS, startJobSweep } from './sweep'

const NOW = Date.parse('2026-05-04T12:00:00.000Z')
const ctx = { session: { id: 'session-1', client: { name: 'claude-code', version: '1.2.3' } } }
const addresses = createAddresses('http://127.0.0.1:3000')

let storage: MemoryStorage
let mode: OrgSourceMode
let service: AgentJobService
let ids: number

beforeEach(() => {
  vi.useFakeTimers({ now: NOW })
  storage = new MemoryStorage()
  mode = 'sample'
  ids = 0
  service = createAgentJobService({
    storage: () => storage,
    mode: () => mode,
    now: () => Date.now(),
    addresses: () => addresses,
    ownerId: 'owner-1',
    newId: () => `job_${String(++ids).padStart(12, '0')}`,
    stderr: () => undefined,
  })
})

afterEach(() => {
  vi.useRealTimers()
})

/** A run the test settles by hand. */
function deferred() {
  let settle!: (o: JobRunOutcome) => void
  const promise = new Promise<JobRunOutcome>((resolve) => (settle = resolve))
  return { promise, settle }
}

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
    clientName: null,
    clientVersion: null,
    sessionId: null,
    createdAt: new Date(NOW).toISOString(),
    finishedAt: null,
    ...patch,
  }
}

async function deployment() {
  const dev = await storage.environments.create({ username: 'dev@x', alias: null, label: 'Dev', orgType: 'sandbox', instanceUrl: null, mode: 'sample' })
  const prod = await storage.environments.create({ username: 'prod@x', alias: null, label: 'Prod', orgType: 'production', instanceUrl: null, mode: 'sample' })
  return storage.deployments.create({
    mode: 'sample', name: 'Release', sourceEnvId: dev.id, targetEnvId: prod.id, sourceUsername: 'dev@x', targetUsername: 'prod@x',
    sourceLabel: 'Dev', targetLabel: 'Prod', targetOrgType: 'production', selectionHash: 'h',
  })
}

describe('newJobId', () => {
  it("mints 'job_' and 12 base32 characters", () => {
    expect(newJobId()).toMatch(/^job_[a-z2-7]{12}$/)
    expect(newJobId(() => new Uint8Array(8))).toBe('job_aaaaaaaaaaaa')
    expect(newJobId()).not.toBe(newJobId())
  })
})

describe('AgentJobService.start (R16.1, R16.7)', () => {
  it('returns a failure that settles inside the window, recorded on the row', async () => {
    const started = await service.start({ kind: 'deployment', links: { deploymentId: 'D1' }, ctx }, async () => ({
      ok: false,
      failure: { from: 'approval', result: { reason: 'validation_required' } },
    }))
    expect(started.settledEarly).toBe(true)
    if (!started.settledEarly) throw new Error('unreachable')
    expect(started.outcome).toMatchObject({ ok: false, failure: { from: 'approval' } })
    expect(started.job.status).toBe('failed')
    expect(started.job.error?.errorCode).toBe('validation_required')

    const stored = await storage.agentJobs.get(started.job.id)
    expect(stored).toMatchObject({ phase: 'done', storedStatus: 'failed', errorCode: 'validation_required' })
    expect(stored?.finishedAt).not.toBeNull()
    expect(service.local.list()).toEqual([])
  })

  it('maps a thrown run to a stored failure', async () => {
    const started = await service.start({ kind: 'retrieve', ctx }, async () => {
      throw new Error('boom')
    })
    expect(started).toMatchObject({ settledEarly: true, job: { status: 'failed', error: { errorCode: 'internal_error' } } })
  })

  it('returns the job id as running after START_RACE_MS and records the later outcome', async () => {
    const run = deferred()
    const pending = service.start({ kind: 'retrieve', links: { projectId: 'proj1' }, ctx }, () => run.promise)
    await vi.advanceTimersByTimeAsync(START_RACE_MS)
    const started = await pending
    expect(started.settledEarly).toBe(false)
    expect(started.job).toMatchObject({ id: 'job_000000000001', kind: 'retrieve', status: 'running', address: addresses.project('proj1') })

    const stored = (await storage.agentJobs.get(started.job.id)) as AgentJobRecord
    expect(stored).toMatchObject({
      phase: 'starting',
      storedStatus: 'running',
      mode: 'sample',
      ownerId: 'owner-1',
      clientName: 'claude-code',
      clientVersion: '1.2.3',
      sessionId: 'session-1',
      projectId: 'proj1',
    })
    expect(service.local.get(started.job.id)).toBeDefined()

    run.settle({ ok: true, result: { files: 3, accessToken: 'secret-value' } })
    await service.local.get(started.job.id)?.settled
    const done = await service.view(started.job.id)
    expect(done).toMatchObject({ status: 'succeeded', error: null })
    expect(done?.result).toMatchObject({ files: 3 })
    expect(JSON.stringify(done?.result)).not.toContain('secret-value')
    expect(service.local.get(started.job.id)).toBeUndefined()
  })

  it('renews the heartbeat every 5 s while the run is in flight, and stops after', async () => {
    const run = deferred()
    const pending = service.start({ kind: 'compare', ctx }, () => run.promise)
    await vi.advanceTimersByTimeAsync(START_RACE_MS)
    const { job } = await pending
    await vi.advanceTimersByTimeAsync(JOB_HEARTBEAT_MS)
    const beat = (await storage.agentJobs.get(job.id))!.heartbeatAt
    expect(beat).toBeGreaterThanOrEqual(NOW + JOB_HEARTBEAT_MS)

    // Still running past the stale window because the heartbeat is renewed.
    await vi.advanceTimersByTimeAsync(JOB_STALE_MS * 2)
    expect((await service.view(job.id))?.status).toBe('running')

    run.settle({ ok: true })
    await service.local.get(job.id)?.settled
    const after = (await storage.agentJobs.get(job.id))!.heartbeatAt
    await vi.advanceTimersByTimeAsync(JOB_HEARTBEAT_MS * 3)
    expect((await storage.agentJobs.get(job.id))!.heartbeatAt).toBe(after)
  })

  it('moves a linked job to tracking once the run hands off, and the linked record decides', async () => {
    const d = await deployment()
    const started = await service.start({ kind: 'validation', links: { deploymentId: d.id }, ctx }, async (job) => {
      await storage.deployments.startValidation(d.id, { testLevel: 'RunLocalTests', selectionHash: 'h' })
      await storage.deployments.recordJob(d.id, 'validation', '0Af000000000001')
      await job.setLinks({ validationJobId: '0Af000000000001' })
      return { ok: true }
    })
    expect(started).toMatchObject({ settledEarly: true, job: { status: 'running', deploymentId: d.id, address: addresses.deployment(d.id) } })
    expect(await storage.agentJobs.get(started.job.id)).toMatchObject({ phase: 'tracking', storedStatus: 'running' })

    await storage.deployments.finishValidation(d.id, {
      status: 'succeeded', finishedAt: new Date(NOW).toISOString(), quickDeployEligible: true, errors: [], testFailures: [],
    })
    // Long after any heartbeat: the linked record is the source of truth.
    vi.setSystemTime(NOW + JOB_STALE_MS * 10)
    expect((await service.view(started.job.id))?.status).toBe('succeeded')
  })

  it('stores progress and step from the handle', async () => {
    const run = deferred()
    const pending = service.start({ kind: 'retrieve', ctx }, async (job) => {
      await job.progress({ step: 'Retrieving', done: 2, total: 10 })
      return run.promise
    })
    await vi.advanceTimersByTimeAsync(START_RACE_MS)
    const { job } = await pending
    expect(await service.view(job.id)).toMatchObject({ step: 'Retrieving', progress: { done: 2, total: 10, components: null, tests: null } })
    run.settle({ ok: true })
    await service.local.get(job.id)?.settled
  })

  it('stores an aborted local run as canceled with its message and no Error_Code', async () => {
    const pending = service.start(
      { kind: 'retrieve', ctx },
      (job) => new Promise<JobRunOutcome>((resolve) => job.signal.addEventListener('abort', () => resolve({ ok: false, failure: { from: 'thrown', error: new Error('aborted') } }))),
    )
    await vi.advanceTimersByTimeAsync(START_RACE_MS)
    const { job } = await pending
    const settled = service.local.get(job.id)!.settled
    expect(service.local.abort(job.id, 'the OpenDeployer MCP process stopped; start the operation again')).toBe(true)
    await settled
    expect(await storage.agentJobs.get(job.id)).toMatchObject({ storedStatus: 'canceled', errorCode: null })
    expect(await service.view(job.id)).toMatchObject({
      status: 'canceled',
      error: null,
      nextAction: 'the OpenDeployer MCP process stopped; start the operation again',
    })
    expect(service.local.abort(job.id)).toBe(false)
  })
})

describe('AgentJobService.view (R16.2, R26.4)', () => {
  it('returns null for a missing row and for a row of the other mode', async () => {
    await storage.agentJobs.create(row({ id: 'job_cli', kind: 'retrieve', mode: 'cli' }))
    expect(await service.view('job_missing')).toBeNull()
    expect(await service.view('job_cli')).toBeNull()
    mode = 'cli'
    expect((await service.view('job_cli'))?.status).toBe('running')
  })

  it('folds a stale local row as failed', async () => {
    await storage.agentJobs.create(row({ id: 'job_old', kind: 'compare', heartbeatAt: NOW - JOB_STALE_MS - 1 }))
    expect(await service.view('job_old')).toMatchObject({ status: 'failed', error: { errorCode: 'internal_error' } })
  })
})

describe('AgentJobService.sweep', () => {
  it('marks stale starting and local rows failed and leaves the rest', async () => {
    const d = await deployment()
    await storage.deployments.startValidation(d.id, { testLevel: 'RunLocalTests', selectionHash: 'h' })
    await storage.deployments.recordJob(d.id, 'validation', '0Af1')
    const stale = NOW - JOB_STALE_MS - 1
    await storage.agentJobs.create(row({ id: 'job_local', kind: 'retrieve', heartbeatAt: stale }))
    await storage.agentJobs.create(row({ id: 'job_start', kind: 'deployment', phase: 'starting', heartbeatAt: stale }))
    // Handed off: the validation is running, so the Job_Monitor tracks it.
    await storage.agentJobs.create(
      row({ id: 'job_handed', kind: 'validation', phase: 'starting', heartbeatAt: stale, deploymentId: d.id, validationJobId: '0Af1' }),
    )
    await storage.agentJobs.create(row({ id: 'job_track', kind: 'deployment', heartbeatAt: stale, deploymentId: d.id }))
    await storage.agentJobs.create(row({ id: 'job_fresh', kind: 'compare' }))

    expect(await service.sweep()).toBe(2)
    expect(await storage.agentJobs.get('job_local')).toMatchObject({ storedStatus: 'failed', phase: 'done', errorCode: 'internal_error' })
    expect(await storage.agentJobs.get('job_start')).toMatchObject({ storedStatus: 'failed', phase: 'done' })
    expect(await storage.agentJobs.get('job_handed')).toMatchObject({ storedStatus: 'running' })
    expect(await storage.agentJobs.get('job_track')).toMatchObject({ storedStatus: 'running' })
    expect(await storage.agentJobs.get('job_fresh')).toMatchObject({ storedStatus: 'running' })
    expect(await service.sweep()).toBe(0)
  })
})

describe('startJobSweep', () => {
  it('registers the sweep as a lease-owner duty every 30 s', async () => {
    const calls: { name: string; ms: number; fn: () => void | Promise<void> }[] = []
    const sweep = vi.fn(async () => 0)
    startJobSweep({ whileOwner: (name, ms, fn) => (calls.push({ name, ms, fn }), () => undefined) }, { sweep })
    expect(calls).toMatchObject([{ name: JOB_SWEEP_DUTY, ms: JOB_SWEEP_MS }])
    expect(JOB_SWEEP_MS).toBe(30_000)
    await calls[0].fn()
    expect(sweep).toHaveBeenCalledTimes(1)
  })
})
