import { beforeEach, describe, expect, it } from 'vitest'
import { approvalInput } from '../../lib/storage/agent-contract-harness'
import { MemoryStorage } from '../../lib/storage/memory'
import { createAddresses } from '../addresses'
import { createProgressReporter, PROGRESS_MIN_INTERVAL_MS, type ProgressNotification } from './progress'
import {
  createAgentJobService,
  WAIT_AGAIN_NEXT_ACTION,
  WAIT_DEFAULT_S,
  WAIT_MAX_S,
  WAIT_MIN_S,
  WAIT_POLL_MS,
  WaitAborted,
  waitTimeoutMs,
  type AgentJobService,
  type AgentJobView,
  type NewAgentJob,
} from './service'

const NOW = Date.parse('2026-05-04T12:00:00.000Z')
const addresses = createAddresses('http://127.0.0.1:3000')

let storage: MemoryStorage
let clock: number
let service: AgentJobService
/** Durations passed to the fake sleep. */
let sleeps: number[]
/** Runs before each fake sleep advances the clock; scripts the job's changes. */
let onSleep: (elapsedMs: number) => Promise<void> | void

const now = () => clock
const sleep = async (ms: number) => {
  sleeps.push(ms)
  await onSleep(clock - NOW)
  clock += ms
}

beforeEach(() => {
  storage = new MemoryStorage()
  clock = NOW
  sleeps = []
  onSleep = () => undefined
  service = createAgentJobService({
    storage: () => storage,
    mode: () => 'sample',
    now,
    addresses: () => addresses,
    ownerId: 'owner-1',
    stderr: () => undefined,
  })
})

function row(patch: Partial<NewAgentJob> & Pick<NewAgentJob, 'id' | 'kind'>): NewAgentJob {
  return {
    mode: 'sample',
    phase: 'tracking',
    ownerId: 'owner-1',
    // Far ahead, so the fake clock never makes the row stale.
    heartbeatAt: NOW + 3_600_000,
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

describe('waitTimeoutMs (R16.4)', () => {
  it('defaults to 50 s and clamps to 1..120 s', () => {
    expect([WAIT_DEFAULT_S, WAIT_MIN_S, WAIT_MAX_S, WAIT_POLL_MS]).toEqual([50, 1, 120, 1_000])
    expect(waitTimeoutMs()).toBe(50_000)
    expect(waitTimeoutMs(0)).toBe(1_000)
    expect(waitTimeoutMs(7)).toBe(7_000)
    expect(waitTimeoutMs(600)).toBe(120_000)
  })
})

describe('AgentJobService.wait (R16.3, R16.5, R16.8)', () => {
  it('returns null for a missing job', async () => {
    expect(await service.wait('job_missing', { sleep })).toBeNull()
  })

  it('returns settled at once for a final job', async () => {
    await storage.agentJobs.create(row({ id: 'job_done', kind: 'retrieve', phase: 'done', storedStatus: 'succeeded', result: { files: 3 } }))
    const result = await service.wait('job_done', { sleep })
    expect(result).toMatchObject({ settled: true, reason: 'settled', waitedSeconds: 0, job: { status: 'succeeded', result: { files: 3 } } })
    expect(sleeps).toEqual([])
  })

  it('polls until the job settles, with the failure next action', async () => {
    await storage.agentJobs.create(row({ id: 'job_r', kind: 'retrieve' }))
    onSleep = async (elapsed) => {
      if (elapsed === 3_000) {
        await storage.agentJobs.update('job_r', { phase: 'done', storedStatus: 'failed', errorCode: 'cli_failed', errorMessage: 'boom' })
      }
    }
    const result = await service.wait('job_r', { timeoutMs: 10_000, sleep })
    expect(result?.reason).toBe('settled')
    expect(result?.settled).toBe(true)
    expect(result?.job.status).toBe('failed')
    expect(result?.nextAction).toBe(result?.job.error?.nextAction)
    expect(result?.waitedSeconds).toBe(4)
    expect(sleeps).toEqual([1_000, 1_000, 1_000, 1_000])
  })

  it('times out with settled false and never sleeps past the deadline', async () => {
    await storage.agentJobs.create(row({ id: 'job_r', kind: 'retrieve' }))
    const result = await service.wait('job_r', { timeoutMs: 2_500, sleep })
    expect(result).toMatchObject({ settled: false, reason: 'timeout', nextAction: WAIT_AGAIN_NEXT_ACTION, waitedSeconds: 2.5 })
    expect(result?.job.status).toBe('running')
    expect(sleeps).toEqual([1_000, 1_000, 500])
    expect(clock).toBe(NOW + 2_500)
  })

  it('clamps the timeout to 1..120 s', async () => {
    await storage.agentJobs.create(row({ id: 'job_r', kind: 'retrieve' }))
    await service.wait('job_r', { timeoutMs: 10, sleep })
    expect(clock).toBe(NOW + 1_000)
  })

  it('returns awaiting_approval at once with the approval next action', async () => {
    const dev = await storage.environments.create({ username: 'dev@x', alias: null, label: 'Dev', orgType: 'sandbox', instanceUrl: null, mode: 'sample' })
    const prod = await storage.environments.create({ username: 'prod@x', alias: null, label: 'Prod', orgType: 'production', instanceUrl: null, mode: 'sample' })
    const deployment = await storage.deployments.create({
      mode: 'sample', name: 'Release', sourceEnvId: dev.id, targetEnvId: prod.id, sourceUsername: 'dev@x', targetUsername: 'prod@x',
      sourceLabel: 'Dev', targetLabel: 'Prod', targetOrgType: 'production', selectionHash: 'h',
    })
    const approval = await storage.approvals.create(
      approvalInput(undefined, { binding: { ...approvalInput().binding, deploymentId: deployment.id }, agentJobId: 'job_d' }),
    )
    await storage.agentJobs.create(row({ id: 'job_d', kind: 'deployment', deploymentId: deployment.id, approvalId: approval.id }))

    const result = await service.wait('job_d', { sleep })
    expect(result).toMatchObject({ settled: false, reason: 'awaiting_approval', job: { status: 'awaiting_approval' } })
    expect(result?.nextAction).toBe(`ask the user to approve in OpenDeployer at ${addresses.approval(approval.id)}`)
    expect(sleeps).toEqual([])
  })

  it('throws WaitAborted when the signal aborts, and writes nothing', async () => {
    await storage.agentJobs.create(row({ id: 'job_r', kind: 'retrieve', step: 'Retrieving' }))
    const before = await storage.agentJobs.get('job_r')
    const controller = new AbortController()
    onSleep = (elapsed) => {
      if (elapsed === 2_000) controller.abort()
    }
    await expect(service.wait('job_r', { signal: controller.signal, sleep })).rejects.toBeInstanceOf(WaitAborted)
    expect(await storage.agentJobs.get('job_r')).toEqual(before)
  })

  it('maps a sleep rejected by the abort to WaitAborted', async () => {
    await storage.agentJobs.create(row({ id: 'job_r', kind: 'retrieve' }))
    const controller = new AbortController()
    const rejecting = async () => {
      controller.abort()
      throw new Error('AbortError')
    }
    await expect(service.wait('job_r', { signal: controller.signal, sleep: rejecting })).rejects.toBeInstanceOf(WaitAborted)
  })

  it('throws WaitAborted before reading when already aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(service.wait('job_missing', { signal: controller.signal, sleep })).rejects.toBeInstanceOf(WaitAborted)
  })
})

describe('createProgressReporter (R16.6, R19.4)', () => {
  function view(step: string | null, done?: number, total?: number | null): Pick<AgentJobView, 'step' | 'progress'> {
    return { step, progress: { components: null, tests: null, ...(done !== undefined ? { done, total: total ?? null } : {}) } }
  }

  it('sends nothing without a progress token', async () => {
    const sent: ProgressNotification[] = []
    const reporter = createProgressReporter({ send: (n) => void sent.push(n), now })
    expect(await reporter.report(view('Retrieving'))).toBe(false)
    expect(sent).toEqual([])
  })

  it('sends only on change, at most once per second, with increasing progress', async () => {
    const sent: ProgressNotification[] = []
    const reporter = createProgressReporter({ progressToken: 'tok', send: (n) => void sent.push(n), now })
    expect(await reporter.report(view('Retrieving', 1, 10))).toBe(true)
    expect(await reporter.report(view('Retrieving', 1, 10))).toBe(false) // unchanged
    clock += PROGRESS_MIN_INTERVAL_MS - 1
    expect(await reporter.report(view('Retrieving', 2, 10))).toBe(false) // too soon
    clock += 1
    expect(await reporter.report(view('Retrieving', 2, 10))).toBe(true)
    clock += 5_000
    expect(await reporter.report(view('Writing files'))).toBe(true)
    expect(sent.map((n) => n.params)).toEqual([
      { progressToken: 'tok', progress: 1, total: 10, message: 'Retrieving' },
      { progressToken: 'tok', progress: 2, total: 10, message: 'Retrieving' },
      { progressToken: 'tok', progress: 3, message: 'Writing files' },
    ])
    expect(sent.every((n) => n.method === 'notifications/progress')).toBe(true)
  })

  it('redacts the step text', async () => {
    const sent: ProgressNotification[] = []
    const reporter = createProgressReporter({ progressToken: 7, send: (n) => void sent.push(n), now })
    await reporter.report(view('Pushing to https://user:s3cret@github.com/acme/repo.git'))
    expect(sent[0].params.message).not.toContain('s3cret')
  })

  it('ignores a failed send', async () => {
    const reporter = createProgressReporter({ progressToken: 'tok', send: async () => { throw new Error('closed') }, now })
    expect(await reporter.report(view('Retrieving'))).toBe(true)
  })

  it('is wired into wait through onProgress', async () => {
    await storage.agentJobs.create(row({ id: 'job_r', kind: 'retrieve', step: 'Retrieving', progress: { done: 0, total: 4 } }))
    onSleep = async (elapsed) => {
      if (elapsed === 1_000) await storage.agentJobs.update('job_r', { progress: { done: 2, total: 4 } })
      if (elapsed === 3_000) await storage.agentJobs.update('job_r', { phase: 'done', storedStatus: 'succeeded' })
    }
    const sent: ProgressNotification[] = []
    const reporter = createProgressReporter({ progressToken: 'tok', send: (n) => void sent.push(n), now })
    const result = await service.wait('job_r', { sleep, onProgress: (job) => reporter.report(job) })
    expect(result?.reason).toBe('settled')
    expect(sent.map((n) => n.params.progress)).toEqual([1, 2])
  })
})
