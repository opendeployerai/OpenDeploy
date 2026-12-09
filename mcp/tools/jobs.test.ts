// Job tools through the dispatch pipeline (R6.13, R16.2 to R16.6, R16.10), over
// a real AgentJobService on MemoryStorage. The cancel paths of the deployment
// service are recorded; the org "confirms" by writing the deployment record.
import { beforeEach, describe, expect, it } from 'vitest'
import type { CancelResult, CancelValidationResult } from '@/lib/deployments/service'
import { MemoryStorage } from '@/lib/storage/memory'
import type { AgentAccessLevel } from '../access/levels'
import { createAddresses } from '../addresses'
import { CANCEL_WAIT_NEXT_ACTION, createAgentJobService, type AgentJobService, type NewAgentJob, WAIT_AGAIN_NEXT_ACTION } from '../jobs/service'
import { dispatch, type DispatchDeps, type DispatchExtra, type ProgressNotification, type ToolCallResult } from '../pipeline'
import { createSessionLimiter } from '../rate-limit'
import type { McpServices } from '../services'
import type { ElicitationPort } from '../tool'
import { TOOL_CATALOG } from './index'
import { cancelJob, getJob, waitForJob } from './jobs'

const CLIENT = { name: 'claude-code', version: '1.2.3' }
const addresses = createAddresses('http://127.0.0.1:3000')
const noElicit: ElicitationPort = { supported: false, request: () => Promise.reject(new Error('no elicitation')) }

type JobOut = { status: string; kind: string; step: string | null; address: string; deploymentId: string | null; approvalId: string | null; nextAction: string | null }
type WaitOut = { job: JobOut; settled: boolean; reason: string; waitedSeconds: number; nextAction: string | null }
type CancelOut = { job: JobOut; requested: boolean; nextAction: string | null }

let storage: MemoryStorage
let service: AgentJobService
let cancels: string[]
let deps: DispatchDeps
let envs: { dev: string; qa: string; prod: string }

const iso = () => new Date().toISOString()

function extra(more: Partial<DispatchExtra> = {}): DispatchExtra {
  return {
    session: {
      id: 'session-1',
      transport: 'stdio',
      client: CLIENT,
      capabilities: undefined,
      limiter: createSessionLimiter({ now: Date.now }),
      elicit: noElicit,
    },
    ...more,
  }
}

function value<T>(result: ToolCallResult): T {
  expect(result.isError, JSON.stringify(result.structuredContent)).toBeUndefined()
  return result.structuredContent as T
}

function errorOf(result: ToolCallResult) {
  expect(result.isError).toBe(true)
  return result.structuredContent as { errorCode: string; message: string; nextAction: string; details?: Record<string, unknown> }
}

function row(patch: Partial<NewAgentJob> & Pick<NewAgentJob, 'id' | 'kind'>): NewAgentJob {
  return {
    mode: 'sample',
    phase: 'tracking',
    ownerId: 'other-owner',
    heartbeatAt: Date.now(),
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
    createdAt: iso(),
    finishedAt: null,
    ...patch,
  }
}

async function addEnv(label: string, orgType: 'sandbox' | 'production', level: AgentAccessLevel): Promise<string> {
  const env = await storage.environments.create({ username: `${label.toLowerCase()}@x`, alias: null, label, orgType, instanceUrl: null, mode: 'sample' })
  await storage.accessLevels.set('environment', env.id, level)
  return env.id
}

/** A queued deployment from Dev to the target, with an Agent_Job row linked to it. */
async function deploymentJob(jobId: string, target: 'QA' | 'Prod', options: { running?: boolean; step?: string; progress?: NewAgentJob['progress'] } = {}) {
  const targetId = target === 'Prod' ? envs.prod : envs.qa
  const d = await storage.deployments.create({
    mode: 'sample', name: 'Release', sourceEnvId: envs.dev, targetEnvId: targetId, sourceUsername: 'dev@x', targetUsername: `${target.toLowerCase()}@x`,
    sourceLabel: 'Dev', targetLabel: target, targetOrgType: target === 'Prod' ? 'production' : 'sandbox', selectionHash: 'h',
  })
  await storage.deployments.queue(d.id)
  if (options.running !== false) await storage.deployments.markRunning(d.id, iso())
  await storage.agentJobs.create(row({ id: jobId, kind: 'deployment', deploymentId: d.id, step: options.step ?? null, progress: options.progress ?? null }))
  return d.id
}

async function finishDeployment(deploymentId: string, status: 'succeeded' | 'canceled') {
  await storage.deployments.finish(deploymentId, { status, finishedAt: iso(), steps: [], errors: [], testFailures: [], failureMessage: null })
}

beforeEach(async () => {
  storage = new MemoryStorage()
  await storage.agentSettings.set({ enabled: true })
  cancels = []
  service = createAgentJobService({
    storage: () => storage,
    mode: () => 'sample',
    addresses: () => addresses,
    ownerId: 'owner-1',
    stderr: () => undefined,
    // The deployment service records the request; the org confirms later.
    cancelDeployment: async (id): Promise<CancelResult> => {
      cancels.push(`deployment:${id}`)
      return { ok: true, deployment: (await storage.deployments.get(id))! }
    },
    cancelValidation: async (id): Promise<CancelValidationResult> => {
      cancels.push(`validation:${id}`)
      return { ok: true, deployment: (await storage.deployments.get(id))! }
    },
    cancelPromotion: async () => {
      throw new Error('not expected')
    },
    releaseProjectLocks: async () => undefined,
  })
  envs = {
    dev: await addEnv('Dev', 'sandbox', 'full-with-approval'),
    qa: await addEnv('QA', 'sandbox', 'full-with-approval'),
    prod: await addEnv('Prod', 'production', 'full-with-approval'),
  }
  deps = {
    storage: () => storage,
    mode: () => 'sample',
    services: () => ({ storage, jobs: service }) as unknown as McpServices,
    serviceAvailable: () => true,
    settingsAddress: () => addresses.agentAccessSettings(),
    outputCheck: 'throw',
    stderr: () => undefined,
  }
})

describe('catalog', () => {
  it('registers the job tools with the categories and annotations of the catalog table', () => {
    const byName = new Map(TOOL_CATALOG.map((tool) => [tool.name, tool]))
    expect(byName.get('get_job')).toMatchObject({ category: 'read', group: 'job', annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } })
    expect(byName.get('wait_for_job')).toMatchObject({ category: 'read', group: 'job', annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } })
    expect(byName.get('cancel_job')).toMatchObject({
      category: 'org-nonprod-write',
      group: 'job',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    })
    expect(cancelJob.categoryFor).toBeUndefined()
    for (const tool of [getJob, waitForJob, cancelJob]) expect(tool.description).toMatch(/Cannot start an Approval_Request/)
  })
})

describe('get_job', () => {
  it("returns the job's view with its deployment and screen address", async () => {
    const deploymentId = await deploymentJob('job_a', 'QA', { step: 'Deploying' })
    const out = value<{ job: JobOut }>(await dispatch(getJob, { jobId: 'job_a' }, extra(), deps))
    expect(out.job).toMatchObject({ kind: 'deployment', status: 'running', step: 'Deploying', deploymentId, address: addresses.deployment(deploymentId) })
    const { items } = await storage.agentAudit.list({ limit: 1 })
    expect(items[0]).toMatchObject({ toolName: 'get_job', outcome: 'ok', jobId: 'job_a', deploymentId })
  })

  it('answers a job of the other mode, or an unknown id, as not_found', async () => {
    await storage.agentJobs.create(row({ id: 'job_cli', kind: 'retrieve', mode: 'cli' }))
    expect(errorOf(await dispatch(getJob, { jobId: 'job_cli' }, extra(), deps)).errorCode).toBe('not_found')
    expect(errorOf(await dispatch(getJob, { jobId: 'job_nope' }, extra(), deps)).errorCode).toBe('not_found')
  })
})

describe('wait_for_job', () => {
  it('refuses a timeout outside 1 to 120 seconds with invalid_input instead of clamping it', async () => {
    await deploymentJob('job_a', 'QA')
    for (const timeoutSeconds of [0, 121, 1.5]) {
      const error = errorOf(await dispatch(waitForJob, { jobId: 'job_a', timeoutSeconds }, extra(), deps))
      expect(error.errorCode).toBe('invalid_input')
      expect(error.details).toMatchObject({ fields: ['timeoutSeconds'] })
    }
  })

  it('returns settled true once the job finishes during the wait', async () => {
    const deploymentId = await deploymentJob('job_a', 'QA')
    setTimeout(() => void finishDeployment(deploymentId, 'succeeded'), 200)
    const out = value<WaitOut>(await dispatch(waitForJob, { jobId: 'job_a', timeoutSeconds: 10 }, extra(), deps))
    expect(out).toMatchObject({ settled: true, reason: 'settled', job: { status: 'succeeded' } })
    expect(out.waitedSeconds).toBeLessThan(3)
  })

  it('returns settled false with "call wait_for_job again" when the timeout passes', async () => {
    await deploymentJob('job_a', 'QA')
    const started = Date.now()
    const result = await dispatch(waitForJob, { jobId: 'job_a', timeoutSeconds: 1 }, extra(), deps)
    const out = value<WaitOut>(result)
    expect(out).toMatchObject({ settled: false, reason: 'timeout', nextAction: WAIT_AGAIN_NEXT_ACTION, job: { status: 'running' } })
    expect(Date.now() - started).toBeGreaterThanOrEqual(900)
    expect(Date.now() - started).toBeLessThan(2_500)
    expect(result.content[0].text).toContain(WAIT_AGAIN_NEXT_ACTION)
  })

  it('returns at once on awaiting_approval with the approval screen as the next action', async () => {
    const deploymentId = await deploymentJob('job_p', 'Prod', { running: false })
    const approval = await storage.approvals.create({
      kind: 'deployment',
      binding: { deploymentId, selectionHash: 'a'.repeat(64), validationId: '0Af000000000001', targetEnvironmentId: envs.prod, targetLabel: 'Prod', testLevel: 'RunLocalTests' },
      bindingHash: 'b'.repeat(64),
      clientIdentity: CLIENT,
      agentJobId: 'job_p',
      requestedAt: iso(),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    })
    const out = value<WaitOut>(await dispatch(waitForJob, { jobId: 'job_p', timeoutSeconds: 60 }, extra(), deps))
    expect(out).toMatchObject({ settled: false, reason: 'awaiting_approval', job: { status: 'awaiting_approval', approvalId: approval.id } })
    expect(out.nextAction).toContain(addresses.approval(approval.id))
    expect(out.waitedSeconds).toBeLessThan(1)
  })

  it('sends progress notifications only when the request carries a progress token', async () => {
    await deploymentJob('job_a', 'QA', { step: 'Deploying', progress: { done: 2, total: 5 } })
    const sent: ProgressNotification[] = []
    const sendNotification = (n: ProgressNotification) => void sent.push(n)

    value<WaitOut>(await dispatch(waitForJob, { jobId: 'job_a', timeoutSeconds: 1 }, extra({ sendNotification }), deps))
    expect(sent).toEqual([])

    value<WaitOut>(await dispatch(waitForJob, { jobId: 'job_a', timeoutSeconds: 1 }, extra({ sendNotification, progressToken: 'tok-1' }), deps))
    // The step and counts did not change during the wait, so one notification.
    expect(sent).toEqual([{ method: 'notifications/progress', params: { progressToken: 'tok-1', progress: 1, total: 5, message: 'Deploying' } }])
  })

  it('stops when the request signal aborts, leaving the job and its records untouched', async () => {
    const deploymentId = await deploymentJob('job_a', 'QA')
    const jobBefore = await storage.agentJobs.get('job_a')
    const deploymentBefore = await storage.deployments.get(deploymentId)
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 150)
    const started = Date.now()
    const result = await dispatch(waitForJob, { jobId: 'job_a', timeoutSeconds: 120 }, extra({ signal: controller.signal }), deps)
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(result.isError).toBe(true)
    expect(await storage.agentJobs.get('job_a')).toEqual(jobBefore)
    expect(await storage.deployments.get(deploymentId)).toEqual(deploymentBefore)
    expect(cancels).toEqual([])
    expect(await service.view('job_a')).toMatchObject({ status: 'running' })
  })
})

describe('cancel_job', () => {
  it('cancels a production deployment job at level non-production with no Approval_Request (R6.13)', async () => {
    await storage.accessLevels.set('environment', envs.dev, 'non-production')
    await storage.accessLevels.set('environment', envs.prod, 'non-production')
    const deploymentId = await deploymentJob('job_p', 'Prod')

    const out = value<CancelOut>(await dispatch(cancelJob, { jobId: 'job_p' }, extra(), deps))
    expect(out).toMatchObject({ requested: true, nextAction: CANCEL_WAIT_NEXT_ACTION, job: { status: 'running' } })
    expect(cancels).toEqual([`deployment:${deploymentId}`])
    expect(await storage.approvals.list({ deploymentId })).toEqual([])
    const { items } = await storage.agentAudit.list({ limit: 1 })
    expect(items[0]).toMatchObject({ toolName: 'cancel_job', outcome: 'ok', category: 'org-nonprod-write', jobId: 'job_p' })

    // Canceled only once the deployment record says so; a second call asks nothing.
    await finishDeployment(deploymentId, 'canceled')
    const again = value<CancelOut>(await dispatch(cancelJob, { jobId: 'job_p' }, extra(), deps))
    expect(again).toMatchObject({ requested: false, job: { status: 'canceled' } })
    expect(cancels).toEqual([`deployment:${deploymentId}`])
  })

  it('is refused at level read-only and answers a job of the other mode as not_found', async () => {
    await storage.accessLevels.set('environment', envs.qa, 'read-only')
    await deploymentJob('job_a', 'QA')
    expect(errorOf(await dispatch(cancelJob, { jobId: 'job_a' }, extra(), deps)).errorCode).toBe('permission_denied')
    await storage.agentJobs.create(row({ id: 'job_cli', kind: 'retrieve', mode: 'cli' }))
    expect(errorOf(await dispatch(cancelJob, { jobId: 'job_cli' }, extra(), deps)).errorCode).toBe('not_found')
    expect(cancels).toEqual([])
  })
})
