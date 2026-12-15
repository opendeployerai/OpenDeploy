// Agent_Job examples (R6.13, R16.8, R16.9, R16.10), with fake services and a
// fake clock injected through the service's deps:
//
// - `view` and `cancel` for each job kind: the view shows `running` with the
//   kind's screen address, `cancel` calls only that kind's cancel path, and
//   the view turns `canceled` only once the fake record says so.
// - The 10 s stdio shutdown grace: a leftover retrieve ends `canceled` with
//   JOB_STOPPED_NEXT_ACTION while a tracked validation is untouched.
// - A `cancel_job` call on a production deployment at level `non-production`
//   goes through the dispatch pipeline's authorize step with route `direct`,
//   creates no Approval_Request, and shows `running` until the fake
//   deployment record turns `canceled`. The tool is a minimal stand-in for the
//   catalog's `cancel_job`.
import { beforeEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { VALIDATION_CANCELED_MESSAGE } from '../../lib/deployment-types'
import type { CancelResult, CancelValidationResult } from '../../lib/deployments/service'
import type { PromotionStepResult } from '../../lib/pipeline/promotion-runner'
import { MemoryStorage } from '../../lib/storage/memory'
import { authorize, loadTargetFacts } from '../access/authorize'
import { createAddresses } from '../addresses'
import { dispatch, type DispatchDeps, type DispatchExtra } from '../pipeline'
import { createSessionLimiter } from '../rate-limit'
import type { McpServices } from '../services'
import { defineTool, type ElicitationPort } from '../tool'
import {
  CANCEL_WAIT_NEXT_ACTION,
  createAgentJobService,
  JOB_STOPPED_NEXT_ACTION,
  SHUTDOWN_GRACE_MS,
  START_RACE_MS,
  type AgentJobKind,
  type AgentJobService,
  type JobHandle,
  type JobRunOutcome,
  type NewAgentJob,
} from './service'

const NOW = Date.parse('2026-05-04T12:00:00.000Z')
const CLIENT = { name: 'claude-code', version: '1.2.3' }
const ctx = { session: { id: 'session-1', transport: 'stdio' as const, client: CLIENT } }
const addresses = createAddresses('http://127.0.0.1:3000')

// --- Fake clock ---------------------------------------------------------------

type Timer = { at: number; cb: () => void; every: number | null }

/** Timers and `now` for the service's deps. `advance` fires due timers in order. */
class FakeClock {
  t = NOW
  private seq = 0
  private readonly timers = new Map<number, Timer>()

  now = () => this.t
  setTimeout = (cb: () => void, ms: number) => this.add(cb, ms, null)
  setInterval = (cb: () => void, ms: number) => this.add(cb, ms, ms)
  clear = (handle: unknown) => void this.timers.delete(handle as number)

  private add(cb: () => void, ms: number, every: number | null): number {
    const id = ++this.seq
    this.timers.set(id, { at: this.t + Math.max(0, ms), cb, every })
    return id
  }

  async advance(ms: number): Promise<void> {
    const end = this.t + ms
    for (;;) {
      await settle()
      let next: [number, Timer] | null = null
      for (const entry of this.timers) {
        if (entry[1].at <= end && (next === null || entry[1].at < next[1].at)) next = entry
      }
      if (next === null) break
      const [id, timer] = next
      this.t = timer.at
      if (timer.every === null) this.timers.delete(id)
      else timer.at += Math.max(1, timer.every)
      timer.cb()
    }
    this.t = end
    await settle()
  }
}

/** Lets every pending promise chain run (MemoryStorage never waits on a timer). */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve))

// --- Fixture ------------------------------------------------------------------

let storage: MemoryStorage
let clock: FakeClock
let service: AgentJobService
let calls: string[]
let lockReleases: number
let ids: number

beforeEach(() => {
  storage = new MemoryStorage()
  clock = new FakeClock()
  calls = []
  lockReleases = 0
  ids = 0
  service = createAgentJobService({
    storage: () => storage,
    mode: () => 'sample',
    now: clock.now,
    addresses: () => addresses,
    ownerId: 'owner-1',
    newId: () => `job_${String(++ids).padStart(12, '0')}`,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clear,
    setInterval: clock.setInterval,
    clearInterval: clock.clear,
    stderr: () => undefined,
    // Fake services: they record the request; the org or runner confirms later.
    cancelDeployment: async (id): Promise<CancelResult> => {
      calls.push(`deployment:${id}`)
      return { ok: true, deployment: (await storage.deployments.get(id))! }
    },
    cancelValidation: async (id): Promise<CancelValidationResult> => {
      calls.push(`validation:${id}`)
      return { ok: true, deployment: (await storage.deployments.get(id))! }
    },
    cancelPromotion: async (projectId, promotionId): Promise<PromotionStepResult> => {
      calls.push(`promotion:${projectId}/${promotionId}`)
      const [run] = await storage.pipelineRuns.listForPromotion(projectId, promotionId)
      return { ok: true, promotion: {} as never, run }
    },
    releaseProjectLocks: async () => {
      lockReleases += 1
    },
  })
})

const iso = (t = clock.t) => new Date(t).toISOString()

function row(patch: Partial<NewAgentJob> & Pick<NewAgentJob, 'id' | 'kind'>): NewAgentJob {
  return {
    mode: 'sample',
    phase: 'tracking',
    ownerId: 'other-owner',
    heartbeatAt: clock.t,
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

/** A Dev to Prod deployment, queued. */
async function prodDeployment() {
  const dev = await storage.environments.create({ username: 'dev@x', alias: null, label: 'Dev', orgType: 'sandbox', instanceUrl: null, mode: 'sample' })
  const prod = await storage.environments.create({ username: 'prod@x', alias: null, label: 'Prod', orgType: 'production', instanceUrl: null, mode: 'sample' })
  const d = await storage.deployments.create({
    mode: 'sample', name: 'Release', sourceEnvId: dev.id, targetEnvId: prod.id, sourceUsername: 'dev@x', targetUsername: 'prod@x',
    sourceLabel: 'Dev', targetLabel: 'Prod', targetOrgType: 'production', selectionHash: 'h',
  })
  await storage.deployments.queue(d.id)
  return { id: d.id, devId: dev.id, prodId: prod.id }
}

async function validatingDeployment(): Promise<string> {
  const d = await prodDeployment()
  await storage.deployments.startValidation(d.id, { testLevel: 'RunLocalTests', selectionHash: 'h' })
  await storage.deployments.recordJob(d.id, 'validation', '0Af1')
  return d.id
}

/** What the deployment service stores once the org accepts a validation cancel. */
async function confirmValidationCanceled(deploymentId: string): Promise<void> {
  await storage.deployments.finishValidation(deploymentId, {
    status: 'failed',
    finishedAt: iso(),
    quickDeployEligible: false,
    errors: [{ component: '', type: '', fileName: '', line: null, column: null, problem: VALIDATION_CANCELED_MESSAGE }],
    testFailures: [],
  })
}

async function confirmDeploymentCanceled(deploymentId: string): Promise<void> {
  await storage.deployments.finish(deploymentId, {
    status: 'canceled', finishedAt: iso(), steps: [], errors: [], testFailures: [], failureMessage: null,
  })
}

/** A retrieve or compare run that stops only when the test lets it, after its signal aborts. */
function stoppableRun() {
  let stop!: () => void
  const stopped = new Promise<void>((resolve) => (stop = resolve))
  const run = (job: JobHandle) =>
    new Promise<JobRunOutcome>((resolve) => {
      job.signal.addEventListener('abort', () => {
        void stopped.then(() => resolve({ ok: false, failure: { from: 'thrown', error: new Error('aborted') } }))
      })
    })
  return { run, stop }
}

async function startRunning(kind: AgentJobKind, run: (job: JobHandle) => Promise<JobRunOutcome>, links = {}) {
  const pending = service.start({ kind, links, ctx }, run)
  await clock.advance(START_RACE_MS)
  const started = await pending
  expect(started.settledEarly).toBe(false)
  return started.job.id
}

// --- view and cancel for each kind (R16.10) -------------------------------------

type KindCase = {
  kind: AgentJobKind
  /** Creates the job and returns its id, the expected screen address, and the expected cancel call. */
  setup(): Promise<{ id: string; address: string; call: string | null; confirm: () => Promise<void> }>
}

const KIND_CASES: KindCase[] = [
  {
    kind: 'validation',
    async setup() {
      const deploymentId = await validatingDeployment()
      await storage.agentJobs.create(row({ id: 'job_val', kind: 'validation', deploymentId, validationJobId: '0Af1' }))
      return {
        id: 'job_val',
        address: addresses.deployment(deploymentId),
        call: `validation:${deploymentId}`,
        confirm: () => confirmValidationCanceled(deploymentId),
      }
    },
  },
  {
    kind: 'deployment',
    async setup() {
      const { id: deploymentId } = await prodDeployment()
      await storage.deployments.markRunning(deploymentId, iso())
      await storage.agentJobs.create(row({ id: 'job_dep', kind: 'deployment', deploymentId }))
      return {
        id: 'job_dep',
        address: addresses.deployment(deploymentId),
        call: `deployment:${deploymentId}`,
        confirm: () => confirmDeploymentCanceled(deploymentId),
      }
    },
  },
  {
    kind: 'promotion',
    async setup() {
      const project = await storage.projects.create({ mode: 'sample', label: 'P', root: '/tmp/p', defaultPackageDir: 'force-app' })
      const run = await storage.pipelineRuns.create({
        promotionId: 'P0001', projectId: project.id, sourceStageId: 's1', destStageId: 's2', storyIds: [], branch: 'promotion/P0001',
      })
      await storage.agentJobs.create(row({ id: 'job_prom', kind: 'promotion', pipelineRunId: run.id }))
      return {
        id: 'job_prom',
        address: addresses.promotion(project.id, 'P0001'),
        call: `promotion:${project.id}/P0001`,
        confirm: async () => void (await storage.pipelineRuns.update(run.id, { status: 'canceled', finishedAt: iso() })),
      }
    },
  },
  {
    // Same process: the AbortController; the row says canceled once the run settles.
    kind: 'retrieve',
    async setup() {
      const { run, stop } = stoppableRun()
      const id = await startRunning('retrieve', run, { projectId: 'proj1' })
      const local = service.local.get(id)!
      return {
        id,
        address: addresses.project('proj1'),
        call: null,
        confirm: async () => {
          expect(local.controller.signal.aborted).toBe(true)
          stop()
          await local.settled
        },
      }
    },
  },
  {
    // Another process: `cancelRequested`; that process writes the canceled row.
    kind: 'compare',
    async setup() {
      await storage.agentJobs.create(row({ id: 'job_cmp', kind: 'compare', projectId: 'proj1' }))
      return {
        id: 'job_cmp',
        address: addresses.project('proj1'),
        call: null,
        confirm: async () => {
          expect(await storage.agentJobs.get('job_cmp')).toMatchObject({ cancelRequested: true })
          await storage.agentJobs.update('job_cmp', { phase: 'done', storedStatus: 'canceled', finishedAt: iso() })
        },
      }
    },
  },
]

describe('view and cancel for each job kind (R16.10)', () => {
  it.each(KIND_CASES)('$kind: running until its record says canceled, through its own cancel path', async ({ kind, setup }) => {
    const job = await setup()

    expect(await service.view(job.id)).toMatchObject({ id: job.id, kind, status: 'running', address: job.address, error: null, finishedAt: null })

    const outcome = await service.cancel(job.id, ctx)
    expect(outcome).toMatchObject({ ok: true, requested: true, nextAction: CANCEL_WAIT_NEXT_ACTION, job: { status: 'running' } })
    expect(calls).toEqual(job.call === null ? [] : [job.call])
    expect((await service.view(job.id))?.status).toBe('running')

    await job.confirm()
    const after = await service.view(job.id)
    expect(after).toMatchObject({ kind, status: 'canceled', error: null, address: job.address })
    expect(after?.finishedAt).not.toBeNull()

    // A final job is returned as it is; nothing is asked twice.
    expect(await service.cancel(job.id, ctx)).toMatchObject({ ok: true, requested: false, job: { status: 'canceled' } })
    expect(calls).toEqual(job.call === null ? [] : [job.call])
  })

  it('answers a job of the other mode as absent for view and cancel', async () => {
    await storage.agentJobs.create(row({ id: 'job_cli', kind: 'retrieve', mode: 'cli' }))
    expect(await service.view('job_cli')).toBeNull()
    expect(await service.cancel('job_cli', ctx)).toEqual({ ok: false, reason: 'not_found' })
  })
})

// --- stdio shutdown grace (R16.8, R16.9) --------------------------------------

describe('stdio shutdown with a fake clock (R16.8, R16.9)', () => {
  it('cancels a retrieve left at 10 s with the next action and leaves a tracked validation untouched', async () => {
    // A validation started through the service and handed to the org (phase `tracking`).
    const deploymentId = await validatingDeployment()
    const validation = await service.start({ kind: 'validation', links: { deploymentId, validationJobId: '0Af1' }, ctx }, async () => ({ ok: true }))
    expect(validation).toMatchObject({ settledEarly: true, job: { status: 'running' } })
    const validationRow = await storage.agentJobs.get(validation.job.id)
    expect(validationRow).toMatchObject({ phase: 'tracking', storedStatus: 'running' })

    // A retrieve that needs 60 s and stops as soon as it is aborted.
    const retrieveId = await startRunning(
      'retrieve',
      (job) =>
        new Promise<JobRunOutcome>((resolve) => {
          const timer = clock.setTimeout(() => resolve({ ok: true, result: { files: 3 } }), 60_000)
          job.signal.addEventListener('abort', () => {
            clock.clear(timer)
            resolve({ ok: false, failure: { from: 'thrown', error: new Error('aborted') } })
          })
        }),
      { projectId: 'proj1' },
    )

    const closedAt = clock.t
    let result: unknown = null
    const done = service.shutdown().then((r) => (result = r))

    await clock.advance(SHUTDOWN_GRACE_MS - 1)
    expect(result).toBeNull()
    expect(await service.view(retrieveId)).toMatchObject({ status: 'running' })

    await clock.advance(1)
    await done
    expect(result).toEqual({ finished: [], canceled: [retrieveId] })

    expect(await service.view(retrieveId)).toMatchObject({
      status: 'canceled',
      error: null,
      nextAction: JOB_STOPPED_NEXT_ACTION,
      finishedAt: iso(closedAt + SHUTDOWN_GRACE_MS),
    })
    expect(JOB_STOPPED_NEXT_ACTION).toBe('the OpenDeployer MCP process stopped; start the operation again')
    expect(lockReleases).toBe(1)
    expect(service.local.list()).toEqual([])

    // The validation is left to the next lease owner's Job_Monitor (R16.8).
    expect(await storage.agentJobs.get(validation.job.id)).toEqual(validationRow)
    expect(await service.view(validation.job.id)).toMatchObject({ status: 'running' })
    expect(calls).toEqual([])
  })
})

// --- cancel_job on a production deployment at non-production (R6.13) ----------

const noElicit: ElicitationPort = { supported: false, request: () => Promise.reject(new Error('no elicitation')) }

/** A minimal stand-in for the catalog's cancel_job, delegating to `service.cancel`. */
function fakeCancelJob(jobs: () => AgentJobService) {
  return defineTool({
    name: 'cancel_job',
    title: 'Cancel a job',
    description: 'Requests cancellation of an Agent_Job. Never starts an Approval_Request.',
    group: 'job',
    category: 'org-nonprod-write',
    needs: [],
    input: z.object({ jobId: z.string() }),
    output: z.object({ jobId: z.string(), status: z.string(), requested: z.boolean(), nextAction: z.string().nullable() }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    targets: (input) => [{ scope: 'job', id: input.jobId }],
    summarize: (out) => `Job ${out.jobId} is ${out.status}.`,
    handler: async (input, toolCtx) => {
      const outcome = await jobs().cancel(input.jobId, toolCtx)
      if (!outcome.ok) throw new Error(`cancel failed: ${outcome.reason}`)
      return {
        ok: true,
        value: { jobId: outcome.job.id, status: outcome.job.status, requested: outcome.requested, nextAction: outcome.nextAction },
        related: { jobId: outcome.job.id },
      }
    },
  })
}

describe('cancel_job on a production deployment at level non-production (R6.13)', () => {
  it('is allowed with route direct, creates no Approval_Request, and shows running until the deployment says canceled', async () => {
    await storage.agentSettings.set({ enabled: true })
    const d = await prodDeployment()
    await storage.accessLevels.set('environment', d.devId, 'non-production')
    await storage.accessLevels.set('environment', d.prodId, 'non-production')
    await storage.deployments.markRunning(d.id, iso())
    await storage.agentJobs.create(row({ id: 'job_prod', kind: 'deployment', deploymentId: d.id }))

    const tool = fakeCancelJob(() => service)

    // The authorize step: the cancel row of the decision table.
    const loaded = await loadTargetFacts(tool, { jobId: 'job_prod' }, { storage: () => storage, mode: () => 'sample' })
    if (!loaded.ok) throw new Error('target lookup failed')
    expect(loaded.facts.environments).toContainEqual(expect.objectContaining({ id: d.prodId, orgType: 'production', level: 'non-production' }))
    const authorizeCtx = { settings: { enabled: true }, targets: loaded.facts, client: CLIENT }
    const descriptor = { name: tool.name, category: tool.category, annotations: { readOnlyHint: false } }
    expect(authorize(descriptor, authorizeCtx)).toEqual({ allow: true, effective: 'non-production', route: 'direct' })
    // Contrast: the same category under any other name is a gated production change.
    expect(authorize({ ...descriptor, name: 'start_deployment' }, authorizeCtx)).toMatchObject({
      allow: false,
      denial: { errorCode: 'permission_denied', label: 'Prod', level: 'non-production', needs: 'full-with-approval' },
    })

    const extra: DispatchExtra = {
      session: {
        id: 'session-1',
        transport: 'stdio',
        client: CLIENT,
        capabilities: undefined,
        limiter: createSessionLimiter({ now: clock.now }),
        elicit: noElicit,
      },
    }
    const deps: DispatchDeps = {
      storage: () => storage,
      mode: () => 'sample',
      now: clock.now,
      services: () => ({ storage }) as unknown as McpServices,
      serviceAvailable: () => true,
      settingsAddress: () => addresses.agentAccessSettings(),
      outputCheck: 'throw',
      stderr: () => undefined,
    }

    const first = await dispatch(tool, { jobId: 'job_prod' }, extra, deps)
    expect(first.isError).toBeUndefined()
    expect(first.structuredContent).toEqual({ jobId: 'job_prod', status: 'running', requested: true, nextAction: CANCEL_WAIT_NEXT_ACTION })
    expect(calls).toEqual([`deployment:${d.id}`])
    expect(await storage.approvals.list({ deploymentId: d.id })).toEqual([])
    const { items } = await storage.agentAudit.list({ limit: 10 })
    expect(items[0]).toMatchObject({ toolName: 'cancel_job', outcome: 'ok', category: 'org-nonprod-write', jobId: 'job_prod' })

    // The org has not confirmed yet.
    expect(await service.view('job_prod')).toMatchObject({ status: 'running', approvalId: null })

    await confirmDeploymentCanceled(d.id)
    expect(await service.view('job_prod')).toMatchObject({ status: 'canceled', error: null })

    const again = await dispatch(tool, { jobId: 'job_prod' }, extra, deps)
    expect(again.structuredContent).toMatchObject({ status: 'canceled', requested: false })
    expect(calls).toEqual([`deployment:${d.id}`])
    expect(await storage.approvals.list({ deploymentId: d.id })).toEqual([])
  })
})
