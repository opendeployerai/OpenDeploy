/**
 * Example tests for the OrgOperationMonitor (task 9.3) with a fake gateway:
 * each status transition of every polled kind, 10 failed reads leading to
 * `failed`, a restart picking up a running row from storage, the interrupted
 * sweep, and no ticks without the Monitor_Lease.
 *
 * Validates: Requirements 6.12, 6.16, 9.6, 10.8, 10.10, 11.4, 12.5, 12.6, 12.8
 */

import { beforeEach, describe, expect, it } from 'vitest'
import { MemoryStorage } from '../storage/memory'
import type { NewOrgOperation, OrgOperation } from '../storage/types'
import type {
  OrgLifecycleGateway,
  SandboxProcessRecord,
  ScratchInfo,
  ScratchOrgReady,
  TestRunProgress,
  TestRunResult,
} from './gateway'
import {
  createOrgOperationMonitor,
  INTERRUPTED_MESSAGE,
  MAX_POLL_FAILURES,
  POLL_MS,
  type OrgOperationMonitorDeps,
} from './operation-monitor'

const START = Date.parse('2026-05-04T12:00:00.000Z')
const DEV_HUB = 'hub@example.com'
const PROD = 'prod@example.com'

// ---------------------------------------------------------------------------
// Fake gateway: each read returns the next scripted answer (the last repeats).

type Answer<T> = T | Error

class FakeGateway {
  readonly mode = 'sample' as const
  calls: string[] = []
  scratch: Answer<ScratchInfo>[] = []
  ready: Answer<ScratchOrgReady> = { username: 'new@scratch.org', orgId: '00DSCRATCH', expirationDate: '2026-05-11' }
  testProgress: Answer<TestRunProgress>[] = []
  testResult: Answer<TestRunResult> = { passed: 3, failed: 0, skipped: 0, coveragePercent: 82, failures: [] }
  sandbox: Answer<SandboxProcessRecord | null>[] = []
  sandboxUser: Answer<{ username: string }> = { username: 'prod@example.com.dev' }

  private next<T>(list: Answer<T>[]): T {
    const value = list.length > 1 ? list.shift()! : list[0]
    if (value instanceof Error) throw value
    return value
  }
  private one<T>(value: Answer<T>): T {
    if (value instanceof Error) throw value
    return value
  }

  async readScratchInfo(devHub: string, jobId: string): Promise<ScratchInfo> {
    this.calls.push(`readScratchInfo:${devHub}:${jobId}`)
    return this.next(this.scratch)
  }
  async resumeScratch(jobId: string): Promise<ScratchOrgReady> {
    this.calls.push(`resumeScratch:${jobId}`)
    return this.one(this.ready)
  }
  async readTestProgress(org: string, id: string): Promise<TestRunProgress> {
    this.calls.push(`readTestProgress:${org}:${id}`)
    return this.next(this.testProgress)
  }
  async readTestResult(org: string, id: string): Promise<TestRunResult> {
    this.calls.push(`readTestResult:${org}:${id}`)
    return this.one(this.testResult)
  }
  async readSandboxProcess(productionOrg: string, name: string): Promise<SandboxProcessRecord | null> {
    this.calls.push(`readSandboxProcess:${productionOrg}:${name}`)
    return this.next(this.sandbox)
  }
  async resumeSandbox(input: { productionOrg: string; name: string }): Promise<{ username: string }> {
    this.calls.push(`resumeSandbox:${input.productionOrg}:${input.name}`)
    return this.one(this.sandboxUser)
  }
}

function scratchInfo(status: ScratchInfo['status'], errorCode: string | null = null): ScratchInfo {
  return { status, errorCode, username: null, orgId: null, expirationDate: null }
}
function testProgress(status: TestRunProgress['status']): TestRunProgress {
  return { status, completed: 1, enqueued: 3, failed: 0 }
}
function sandboxRecord(status: string, copyProgress = 40): SandboxProcessRecord {
  return { name: 'DEV', status, copyProgress, createdDate: '2026-05-04T11:00:00.000Z' }
}

// ---------------------------------------------------------------------------
// Fixtures

let clock: number
let storage: MemoryStorage
let gateway: FakeGateway
let saved: { username: string; label: string }[]
let orgListRefreshes: number
let quotaInvalidations: (string | undefined)[]
let sandboxInvalidations: string[]
let pushes: { projectId: string; org: string }[]

function monitor(extra: Partial<OrgOperationMonitorDeps> = {}) {
  return createOrgOperationMonitor({
    storage: () => storage,
    gateway: async () => gateway as unknown as OrgLifecycleGateway,
    service: () =>
      ({
        invalidateQuota: (devHub?: string) => {
          quotaInvalidations.push(devHub)
        },
        invalidateSandboxList: (productionOrg: string) => {
          sandboxInvalidations.push(productionOrg)
        },
        push: async (input: { projectId: string; org: string }) => {
          pushes.push(input)
          return { ok: true, value: { id: 'push-op-1' } }
        },
      }) as never,
    registry: () =>
      ({
        listOrgs: async () => {
          orgListRefreshes++
          return []
        },
        save: async (input: { username: string; label: string }) => {
          saved.push(input)
          return { ok: true, value: { id: `env-${saved.length}` } }
        },
      }) as never,
    mode: () => 'sample',
    now: () => clock,
    isOwnerAlive: () => false,
    log: () => undefined,
    sweepOnStart: false,
    ...extra,
  })
}

async function running(input: Partial<NewOrgOperation> & Pick<NewOrgOperation, 'kind'>): Promise<OrgOperation> {
  return storage.orgOperations.create({
    mode: 'sample',
    status: 'running',
    targetKey: `target:${input.kind}:${Math.random()}`,
    targetLabel: 'label',
    params: {},
    actor: 'user',
    ...input,
  })
}

const scratchOp = (params: Record<string, unknown> = {}) =>
  running({
    kind: 'scratch_create',
    parentOrg: DEV_HUB,
    jobRef: '2SR000000000001',
    params: { devHub: DEV_HUB, alias: 'feature', saveAsLabel: null, pushProjectId: null, agentSessionId: null, ...params },
  })
const testOp = () =>
  running({
    kind: 'test_run',
    jobRef: '707000000000001',
    params: { org: 'dev@example.com', level: 'RunLocalTests', classNames: null, agentSessionId: null },
  })
const sandboxOp = (kind: 'sandbox_create' | 'sandbox_refresh', params: Record<string, unknown> = {}) =>
  running({ kind, parentOrg: PROD, jobRef: 'DEV', params: { productionOrg: PROD, name: 'DEV', ...params } })

const get = async (id: string) => (await storage.orgOperations.get(id))!

beforeEach(() => {
  clock = START
  storage = new MemoryStorage()
  gateway = new FakeGateway()
  saved = []
  orgListRefreshes = 0
  quotaInvalidations = []
  sandboxInvalidations = []
  pushes = []
})

// ---------------------------------------------------------------------------
// Scratch creation

describe('scratch_create transitions', () => {
  it.each(['New', 'Creating'] as const)('%s keeps the operation running and stores the status', async (status) => {
    gateway.scratch = [scratchInfo(status)]
    const op = await scratchOp()
    await monitor().tick()
    const row = await get(op.id)
    expect(row.status).toBe('running')
    expect(row.progress).toEqual({ status })
    expect(row.lastPolledAt).toBe(START)
    expect(row.finishedAt).toBeNull()
    expect(gateway.calls).toEqual([`readScratchInfo:${DEV_HUB}:2SR000000000001`])
  })

  it('Active resumes the scratch org, records it, saves the Environment, and succeeds (R6.12)', async () => {
    gateway.scratch = [scratchInfo('Active')]
    const op = await scratchOp({ saveAsLabel: 'Feature', pushProjectId: 'proj-1' })
    await monitor().tick()

    expect(gateway.calls).toContain('resumeScratch:2SR000000000001')
    const row = await get(op.id)
    expect(row.status).toBe('succeeded')
    expect(row.finishedAt).not.toBeNull()
    expect(row.result).toMatchObject({
      username: 'new@scratch.org',
      orgId: '00DSCRATCH',
      alias: 'feature',
      expirationDate: '2026-05-11',
      environmentId: 'env-1',
      environmentError: null,
      pushOperationId: 'push-op-1',
      pushError: null,
    })
    const managed = await storage.managedScratchOrgs.list('sample')
    expect(managed).toHaveLength(1)
    expect(managed[0]).toMatchObject({ username: 'new@scratch.org', devHubUsername: DEV_HUB, operationId: op.id })
    expect(saved).toEqual([{ username: 'new@scratch.org', label: 'Feature' }])
    expect(orgListRefreshes).toBe(1)
    expect(quotaInvalidations).toEqual([DEV_HUB])
    expect(pushes).toEqual([{ projectId: 'proj-1', org: 'new@scratch.org' }])
  })

  it('Error fails the operation with the ErrorCode (R6.16)', async () => {
    gateway.scratch = [scratchInfo('Error', 'C-1033')]
    const op = await scratchOp()
    await monitor().tick()
    const row = await get(op.id)
    expect(row.status).toBe('failed')
    expect(row.errorMessage).toContain('C-1033')
    expect(row.finishedAt).not.toBeNull()
    expect(gateway.calls).not.toContain('resumeScratch:2SR000000000001')
    expect(await storage.managedScratchOrgs.list('sample')).toEqual([])
    expect(quotaInvalidations).toEqual([DEV_HUB])
  })

  it('Deleted fails the operation', async () => {
    gateway.scratch = [scratchInfo('Deleted')]
    const op = await scratchOp()
    await monitor().tick()
    const row = await get(op.id)
    expect(row.status).toBe('failed')
    expect(row.errorMessage).toMatch(/deleted/i)
    expect(gateway.calls).not.toContain('resumeScratch:2SR000000000001')
  })

  it('New, Creating, then Active over spaced reads', async () => {
    gateway.scratch = [scratchInfo('New'), scratchInfo('Creating'), scratchInfo('Active')]
    const op = await scratchOp()
    const m = monitor()
    await m.tick()
    expect((await get(op.id)).progress).toEqual({ status: 'New' })
    await m.tick() // not due yet
    expect(gateway.calls.filter((c) => c.startsWith('readScratchInfo'))).toHaveLength(1)
    clock += POLL_MS.scratch_create
    await m.tick()
    expect((await get(op.id)).progress).toEqual({ status: 'Creating' })
    clock += POLL_MS.scratch_create
    await m.tick()
    expect((await get(op.id)).status).toBe('succeeded')
  })
})

// ---------------------------------------------------------------------------
// Test_Runs

describe('test_run transitions', () => {
  it.each(['Queued', 'Processing'] as const)('%s keeps the operation running with its progress', async (status) => {
    gateway.testProgress = [testProgress(status)]
    const op = await testOp()
    await monitor().tick()
    const row = await get(op.id)
    expect(row.status).toBe('running')
    expect(row.progress).toEqual(testProgress(status))
    expect(gateway.calls.some((c) => c.startsWith('readTestResult'))).toBe(false)
  })

  it('Completed with no failures reads the result and succeeds (R9.6)', async () => {
    gateway.testProgress = [testProgress('Completed')]
    const op = await testOp()
    await monitor().tick()
    expect(gateway.calls).toContain('readTestResult:dev@example.com:707000000000001')
    const row = await get(op.id)
    expect(row.status).toBe('succeeded')
    expect(row.errorMessage).toBeNull()
    expect(row.result).toEqual(gateway.testResult)
    expect(row.finishedAt).not.toBeNull()
  })

  it('Completed with failing tests stores the result and fails', async () => {
    gateway.testProgress = [testProgress('Completed')]
    gateway.testResult = {
      passed: 2,
      failed: 1,
      skipped: 0,
      coveragePercent: 70,
      failures: [{ className: 'AccountTest', methodName: 'testInsert', message: 'boom', stackTrace: 'line 3' }],
    }
    const op = await testOp()
    await monitor().tick()
    const row = await get(op.id)
    expect(row.status).toBe('failed')
    expect(row.errorMessage).toBe('1 of 3 tests failed.')
    expect(row.result).toEqual(gateway.testResult)
  })

  it('Failed reads the result and fails the operation (R9.6)', async () => {
    gateway.testProgress = [testProgress('Failed')]
    gateway.testResult = { passed: 0, failed: 0, skipped: 0, coveragePercent: null, failures: [] }
    const op = await testOp()
    await monitor().tick()
    expect(gateway.calls).toContain('readTestResult:dev@example.com:707000000000001')
    const row = await get(op.id)
    expect(row.status).toBe('failed')
    expect(row.errorMessage).toBe('The test run failed.')
    expect(row.result).toEqual(gateway.testResult)
  })

  it('Aborted cancels the operation without reading a result', async () => {
    gateway.testProgress = [testProgress('Aborted')]
    const op = await testOp()
    await monitor().tick()
    const row = await get(op.id)
    expect(row.status).toBe('canceled')
    expect(row.finishedAt).not.toBeNull()
    expect(gateway.calls.some((c) => c.startsWith('readTestResult'))).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Sandboxes

describe('sandbox_create and sandbox_refresh transitions', () => {
  it.each(['sandbox_create', 'sandbox_refresh'] as const)('%s: an in-progress status stores the copy progress', async (kind) => {
    gateway.sandbox = [sandboxRecord('Processing', 35)]
    const op = await sandboxOp(kind)
    await monitor().tick()
    const row = await get(op.id)
    expect(row.status).toBe('running')
    expect(row.progress).toEqual({ status: 'Processing', copyProgress: 35 })
    expect(gateway.calls).toEqual([`readSandboxProcess:${PROD}:DEV`])
  })

  it('sandbox_create: Completed resumes the sandbox and saves the Environment (R10.8)', async () => {
    gateway.sandbox = [sandboxRecord('Completed', 100)]
    const op = await sandboxOp('sandbox_create', { saveAsLabel: 'Dev sandbox' })
    await monitor().tick()
    expect(gateway.calls).toContain(`resumeSandbox:${PROD}:DEV`)
    const row = await get(op.id)
    expect(row.status).toBe('succeeded')
    expect(row.result).toEqual({ username: 'prod@example.com.dev', environmentId: 'env-1', environmentError: null })
    expect(saved).toEqual([{ username: 'prod@example.com.dev', label: 'Dev sandbox' }])
    // Sandbox authorization refreshes the Org_List (org-metadata-cache R8.3) and marks the Sandbox_List stale (R9.4).
    expect(orgListRefreshes).toBe(1)
    expect(sandboxInvalidations).toEqual([PROD])
  })

  it('sandbox_refresh: Completed resumes the sandbox without saving an Environment (R11.4)', async () => {
    gateway.sandbox = [sandboxRecord('Completed', 100)]
    const op = await sandboxOp('sandbox_refresh', { saveAsLabel: 'ignored' })
    await monitor().tick()
    expect(gateway.calls).toContain(`resumeSandbox:${PROD}:DEV`)
    const row = await get(op.id)
    expect(row.status).toBe('succeeded')
    expect(row.result).toEqual({ username: 'prod@example.com.dev', environmentId: null, environmentError: null })
    expect(saved).toEqual([])
    expect(orgListRefreshes).toBe(1)
    expect(sandboxInvalidations).toEqual([PROD])
  })

  it.each([
    ['sandbox_create', 'Error'],
    ['sandbox_create', 'Error: license limit'],
    ['sandbox_refresh', 'Discarded'],
  ] as const)('%s: the status %s fails the operation (R10.10)', async (kind, status) => {
    gateway.sandbox = [sandboxRecord(status)]
    const op = await sandboxOp(kind)
    await monitor().tick()
    const row = await get(op.id)
    expect(row.status).toBe('failed')
    expect(row.errorMessage).toContain(status)
    expect(gateway.calls.some((c) => c.startsWith('resumeSandbox'))).toBe(false)
    expect(sandboxInvalidations).toEqual([PROD])
  })

  it('a missing SandboxProcess counts as a failed read', async () => {
    gateway.sandbox = [null]
    const op = await sandboxOp('sandbox_create')
    await monitor({ backoffMs: () => 1_000 }).tick()
    const row = await get(op.id)
    expect(row.status).toBe('running')
    expect(row.pollFailures).toBe(1)
    expect(row.nextAttemptAt).toBe(START + 1_000)
  })
})

// ---------------------------------------------------------------------------
// Failed reads

describe('failed reads', () => {
  it(`fails a scratch creation with the last error after ${MAX_POLL_FAILURES} failed reads`, async () => {
    expect(MAX_POLL_FAILURES).toBe(10)
    gateway.scratch = Array.from({ length: 10 }, (_, i) => new Error(`read failed ${i + 1}`))
    const op = await scratchOp()
    const m = monitor({ backoffMs: () => 1_000 })
    for (let i = 1; i <= 9; i++) {
      await m.tick()
      const row = await get(op.id)
      expect(row.status).toBe('running')
      expect(row.pollFailures).toBe(i)
      expect(row.nextAttemptAt).toBe(clock + 1_000)
      clock += POLL_MS.scratch_create
    }
    await m.tick()
    const row = await get(op.id)
    expect(row.status).toBe('failed')
    expect(row.pollFailures).toBe(10)
    expect(row.errorMessage).toContain('read failed 10')
    expect(row.nextAttemptAt).toBeNull()
    expect(row.finishedAt).not.toBeNull()
    expect(quotaInvalidations).toEqual([DEV_HUB])
  })

  it('a successful read resets the failure count', async () => {
    gateway.scratch = [new Error('flaky'), scratchInfo('Creating')]
    const op = await scratchOp()
    const m = monitor({ backoffMs: () => 1_000 })
    await m.tick()
    expect((await get(op.id)).pollFailures).toBe(1)
    clock += POLL_MS.scratch_create
    await m.tick()
    const row = await get(op.id)
    expect(row).toMatchObject({ status: 'running', pollFailures: 0, nextAttemptAt: null })
  })
})

// ---------------------------------------------------------------------------
// Restart

describe('restart pick-up (R12.5)', () => {
  it('a second monitor over the same storage resumes a running scratch creation from its stored job id', async () => {
    gateway.scratch = [scratchInfo('Creating'), scratchInfo('Active')]
    const op = await scratchOp()
    const first = monitor()
    await first.tick()
    first.stop()
    expect((await get(op.id)).progress).toEqual({ status: 'Creating' })

    // A new process: new monitor, same storage. The stored lastPolledAt keeps the spacing.
    const second = monitor()
    await second.tick()
    expect(gateway.calls.filter((c) => c.startsWith('readScratchInfo'))).toHaveLength(1)
    clock += POLL_MS.scratch_create
    await second.tick()
    expect(gateway.calls.at(-2)).toBe(`readScratchInfo:${DEV_HUB}:2SR000000000001`)
    expect((await get(op.id)).status).toBe('succeeded')
  })

  it('a second monitor resumes a running sandbox refresh by Sandbox_Name', async () => {
    gateway.sandbox = [sandboxRecord('Completed', 100)]
    const op = await sandboxOp('sandbox_refresh')
    await monitor().tick()
    expect((await get(op.id)).status).toBe('succeeded')
    expect(gateway.calls[0]).toBe(`readSandboxProcess:${PROD}:DEV`)
  })
})

// ---------------------------------------------------------------------------
// Startup sweep

describe('startup sweep (R12.8)', () => {
  it('fails every non-resumable kind whose owner is gone, once, and leaves polled kinds alone', async () => {
    const dead = { ownerId: 'dead:1' }
    const push = await running({ kind: 'push', ...dead })
    const pull = await running({ kind: 'pull', ...dead, status: 'pending' })
    const scratchDelete = await running({ kind: 'scratch_delete', parentOrg: DEV_HUB, ...dead })
    const sandboxDelete = await running({ kind: 'sandbox_delete', ...dead })
    const livePush = await running({ kind: 'push', ownerId: 'live:2' })
    gateway.testProgress = [testProgress('Processing')]
    const test = await testOp()

    const m = monitor({ sweepOnStart: true, isOwnerAlive: (id) => id === 'live:2' })
    await m.tick()

    for (const op of [push, pull, scratchDelete, sandboxDelete]) {
      expect(await get(op.id)).toMatchObject({ status: 'failed', errorMessage: INTERRUPTED_MESSAGE })
    }
    expect((await get(livePush.id)).status).toBe('running')
    expect((await get(test.id)).status).toBe('running')
    expect(quotaInvalidations).toEqual([DEV_HUB])

    // The sweep runs once per monitor: a later interrupted row is not swept on the next tick.
    const later = await running({ kind: 'pull', ...dead })
    clock += POLL_MS.test_run
    await m.tick()
    expect((await get(later.id)).status).toBe('running')
  })

  it('waits for the lease before sweeping', async () => {
    const push = await running({ kind: 'push', ownerId: 'dead:1' })
    let owner = false
    let swept = 0
    const m = monitor({ sweepOnStart: true, shouldTick: () => owner, onSwept: () => swept++ })
    await m.tick()
    expect((await get(push.id)).status).toBe('running')
    expect(swept).toBe(0)
    owner = true
    await m.tick()
    expect((await get(push.id)).status).toBe('failed')
    expect(swept).toBe(1)
  })
})

// ---------------------------------------------------------------------------
// Monitor_Lease

describe('no ticks without the lease (R12.6)', () => {
  it('neither reads nor writes while shouldTick is false, and polls once the lease is held', async () => {
    gateway.scratch = [scratchInfo('Creating')]
    const op = await scratchOp()
    let owner = false
    let timerCallback: (() => void) | null = null
    const m = monitor({
      shouldTick: () => owner,
      setInterval: (callback) => {
        timerCallback = callback
        return 1
      },
      clearInterval: () => undefined,
    })
    m.start()
    expect(m.running).toBe(true)
    for (let i = 0; i < 3; i++) {
      timerCallback!()
      await m.tick()
      clock += POLL_MS.scratch_create
    }
    expect(gateway.calls).toEqual([])
    expect(await get(op.id)).toMatchObject({ lastPolledAt: null, progress: null, pollFailures: 0 })

    owner = true
    await m.tick()
    expect(gateway.calls).toHaveLength(1)
    expect((await get(op.id)).lastPolledAt).toBe(clock)

    owner = false
    clock += POLL_MS.scratch_create
    await m.tick()
    expect(gateway.calls).toHaveLength(1)
    m.stop()
    expect(m.running).toBe(false)
  })
})
