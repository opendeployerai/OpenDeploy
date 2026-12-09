// AgentJobService.shutdown (R1.10, R16.8, R16.9): the stdio grace period for
// local retrieve and compare runs, with fake timers.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createDatabaseProjectLock, type DatabaseProjectLock } from '../../lib/projects/lock'
import { MemoryStorage } from '../../lib/storage/memory'
import { createAddresses } from '../addresses'
import {
  createAgentJobService,
  JOB_STOPPED_NEXT_ACTION,
  SHUTDOWN_GRACE_MS,
  START_RACE_MS,
  type AgentJobService,
  type JobHandle,
  type JobRunOutcome,
  type NewAgentJob,
} from './service'

const NOW = Date.parse('2026-05-04T12:00:00.000Z')
const ctx = { session: { id: 'session-1', client: { name: 'claude-code', version: '1.2.3' } } }
const addresses = createAddresses('http://127.0.0.1:3000')

let storage: MemoryStorage
let lock: DatabaseProjectLock
let service: AgentJobService
let ids: number
let releaseAllCalls: number

beforeEach(() => {
  vi.useFakeTimers({ now: NOW })
  storage = new MemoryStorage()
  lock = createDatabaseProjectLock({ storage: () => storage, now: () => Date.now(), ownerId: 'owner-1' })
  ids = 0
  releaseAllCalls = 0
  service = createAgentJobService({
    storage: () => storage,
    mode: () => 'sample',
    now: () => Date.now(),
    addresses: () => addresses,
    ownerId: 'owner-1',
    newId: () => `job_${String(++ids).padStart(12, '0')}`,
    stderr: () => undefined,
    releaseProjectLocks: async () => {
      releaseAllCalls += 1
      await lock.releaseAll()
    },
  })
})

afterEach(() => {
  vi.useRealTimers()
})

/** A retrieve that holds the project's lock until it finishes after `ms` or its signal aborts. */
function retrieveFor(projectId: string, ms: number) {
  return async (job: JobHandle): Promise<JobRunOutcome> => {
    const held = await lock.withLock(projectId, 'retrieve', () =>
      new Promise<JobRunOutcome>((resolve) => {
        const timer = setTimeout(() => resolve({ ok: true, result: { files: 3 } }), ms)
        job.signal.addEventListener('abort', () => {
          clearTimeout(timer)
          resolve({ ok: false, failure: { from: 'thrown', error: new Error('aborted') } })
        })
      }),
    )
    return held.ok ? held.value : { ok: false, failure: { from: 'thrown', error: new Error('busy') } }
  }
}

async function startRunning(kind: 'retrieve' | 'compare', run: (job: JobHandle) => Promise<JobRunOutcome>) {
  const pending = service.start({ kind, links: { projectId: 'proj1' }, ctx }, run)
  await vi.advanceTimersByTimeAsync(START_RACE_MS)
  const started = await pending
  expect(started.settledEarly).toBe(false)
  return started.job.id
}

function validationRow(): NewAgentJob {
  return {
    id: 'job_val',
    kind: 'validation',
    mode: 'sample',
    phase: 'tracking',
    ownerId: 'owner-1',
    heartbeatAt: NOW,
    cancelRequested: false,
    deploymentId: 'D1',
    validationJobId: '0Af000000000001',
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
    sessionId: 'session-1',
    createdAt: new Date(NOW).toISOString(),
    finishedAt: null,
  }
}

describe('AgentJobService.shutdown (R16.9)', () => {
  it('records a retrieve that finishes within the grace period normally', async () => {
    const id = await startRunning('retrieve', retrieveFor('proj1', 8_000))
    const done = service.shutdown({ graceMs: SHUTDOWN_GRACE_MS })
    await vi.advanceTimersByTimeAsync(5_000)
    expect(await done).toEqual({ finished: [id], canceled: [] })

    expect(await service.view(id)).toMatchObject({ status: 'succeeded', error: null, result: { files: 3 } })
    expect(await lock.holder('proj1')).toBeNull()
    expect(releaseAllCalls).toBe(0)
  })

  it('cancels a retrieve still running at 10 s with JOB_STOPPED_NEXT_ACTION and releases its lock; a validation is untouched', async () => {
    await storage.agentJobs.create(validationRow())
    const before = await storage.agentJobs.get('job_val')
    const id = await startRunning('retrieve', retrieveFor('proj1', 60_000))
    expect(await lock.holder('proj1')).toMatchObject({ operation: 'retrieve' })

    let result: unknown = null
    const done = service.shutdown().then((r) => (result = r))
    await vi.advanceTimersByTimeAsync(SHUTDOWN_GRACE_MS - 1)
    expect(result).toBeNull()
    expect((await storage.agentJobs.get(id))?.storedStatus).toBe('running')
    await vi.advanceTimersByTimeAsync(1)
    await done
    expect(result).toEqual({ finished: [], canceled: [id] })

    expect(await storage.agentJobs.get(id)).toMatchObject({
      storedStatus: 'canceled',
      phase: 'done',
      errorCode: null,
      errorMessage: JOB_STOPPED_NEXT_ACTION,
    })
    expect(await service.view(id)).toMatchObject({ status: 'canceled', error: null, nextAction: JOB_STOPPED_NEXT_ACTION })
    expect(await lock.holder('proj1')).toBeNull()
    expect(releaseAllCalls).toBe(1)
    expect(service.local.list()).toEqual([])

    // Tracked by the next lease owner (R16.8).
    expect(await storage.agentJobs.get('job_val')).toEqual(before)
  })

  it('stores a run that ignores the abort as canceled itself, and frees its lock through the backstop', async () => {
    const id = await startRunning('compare', async () => {
      const handle = await lock.acquire('proj1', 'compare')
      expect(handle.ok).toBe(true)
      return new Promise<JobRunOutcome>(() => undefined) // never settles, never releases
    })
    const done = service.shutdown()
    await vi.advanceTimersByTimeAsync(SHUTDOWN_GRACE_MS + 1_000)
    expect(await done).toEqual({ finished: [], canceled: [id] })

    expect(await storage.agentJobs.get(id)).toMatchObject({ storedStatus: 'canceled', errorCode: null, errorMessage: JOB_STOPPED_NEXT_ACTION })
    expect(await lock.holder('proj1')).toBeNull()
  })

  it('is idempotent', async () => {
    const first = service.shutdown()
    expect(service.shutdown()).toBe(first)
    expect(await first).toEqual({ finished: [], canceled: [] })
  })
})
