import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { NewApprovalRequest } from '../../../mcp/approvals/service'
import type { NewAuditEntry } from '../../../mcp/audit'
import type { NewAgentJob } from '../../../mcp/jobs/service'
import { SqliteStorage } from './index'

const HASH_A = 'a'.repeat(64)
const HASH_B = 'b'.repeat(64)
const T0 = '2025-01-01T00:00:00.000Z'

let dir: string
let dbPath: string
const opened: SqliteStorage[] = []

/** Each call opens its own connection to the same file, as a second process would. */
function makeStorage(now?: () => Date): SqliteStorage {
  const storage = new SqliteStorage({ path: dbPath, now })
  opened.push(storage)
  return storage
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'opendeploy-agent-'))
  dbPath = join(dir, 'opendeploy.db')
})

afterEach(() => {
  for (const storage of opened.splice(0)) storage.close()
  rmSync(dir, { recursive: true, force: true })
})

function approvalInput(bindingHash = HASH_A, overrides: Partial<NewApprovalRequest> = {}): NewApprovalRequest {
  return {
    kind: 'deployment',
    binding: {
      deploymentId: 'dep-1',
      selectionHash: 'sel',
      validationId: '0Af000000000001',
      targetEnvironmentId: 'env-prod',
      targetLabel: 'Production',
      testLevel: 'RunLocalTests',
    },
    bindingHash,
    clientIdentity: { name: 'claude', version: '1.0' },
    agentJobId: null,
    requestedAt: T0,
    expiresAt: '2025-01-02T00:00:00.000Z',
    ...overrides,
  }
}

function auditEntry(overrides: Partial<NewAuditEntry> = {}): NewAuditEntry {
  return {
    kind: 'tool',
    at: T0,
    transport: 'stdio',
    sessionId: 's1',
    clientName: 'claude',
    clientVersion: '1.0',
    toolName: 'list_deployments',
    category: 'read',
    approvalEvent: null,
    channel: null,
    outcome: 'ok',
    errorCode: null,
    argumentsJson: '{}',
    argumentsTruncated: false,
    durationMs: 5,
    environmentIds: [],
    projectId: null,
    deploymentId: null,
    promotionId: null,
    pipelineRunId: null,
    storyId: null,
    approvalId: null,
    jobId: null,
    summary: 'ok',
    ...overrides,
  }
}

function jobInput(overrides: Partial<NewAgentJob> = {}): NewAgentJob {
  return {
    id: 'job_aaaaaaaaaaaa',
    kind: 'retrieve',
    mode: 'sample',
    phase: 'starting',
    ownerId: 'owner-1',
    heartbeatAt: 1000,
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
    createdAt: T0,
    finishedAt: null,
    ...overrides,
  }
}

describe('SqliteStorage agentSettings, accessLevels, mcpToken', () => {
  it('defaults every switch off, keeps the stored value on a refused set, and persists', async () => {
    const storage = makeStorage()
    expect(await storage.agentSettings.get()).toEqual({
      enabled: false,
      httpEnabled: false,
      elicitationApproval: false,
      auditRetentionDays: 90,
    })
    expect(await storage.agentSettings.set({ enabled: true, auditRetentionDays: 3650 })).toMatchObject({
      enabled: true,
      auditRetentionDays: 3650,
    })
    for (const bad of [0, 3651, 1.5]) {
      await expect(
        storage.agentSettings.set({ httpEnabled: true, auditRetentionDays: bad }),
      ).rejects.toMatchObject({ constraint: 'audit_retention_range' })
    }
    expect(await makeStorage().agentSettings.get()).toEqual({
      enabled: true,
      httpEnabled: false,
      elicitationApproval: false,
      auditRetentionDays: 3650,
    })
  })

  it('fillMissing sets only ids with no stored level', async () => {
    const storage = makeStorage()
    await storage.accessLevels.set('environment', 'e1', 'read-only')
    expect(await storage.accessLevels.fillMissing('environment', ['e1', 'e2', 'e2'])).toEqual(['e2'])
    expect(await storage.accessLevels.get('environment', 'e1')).toBe('read-only')
    expect(await storage.accessLevels.get('project', 'e2')).toBeNull()
    await storage.accessLevels.set('project', 'p1', 'off')
    await storage.accessLevels.remove('environment', 'e1')
    expect(await storage.accessLevels.list()).toEqual([
      { scope: 'environment', scopeId: 'e2', level: 'full-with-approval' },
      { scope: 'project', scopeId: 'p1', level: 'off' },
    ])
    expect(await storage.accessLevels.list('project')).toEqual([{ scope: 'project', scopeId: 'p1', level: 'off' }])
  })

  it('keeps createdAt and sets rotatedAt on token replace', async () => {
    const storage = makeStorage()
    expect(await storage.mcpToken.get()).toBeNull()
    await storage.mcpToken.replace(HASH_A, T0)
    await storage.mcpToken.replace(HASH_B, '2025-01-05T00:00:00.000Z')
    expect(await storage.mcpToken.get()).toEqual({ hash: HASH_B, createdAt: T0, rotatedAt: '2025-01-05T00:00:00.000Z' })
    await expect(storage.mcpToken.replace('short', T0)).rejects.toMatchObject({ constraint: 'agent_value_invalid' })
  })
})

describe('SqliteStorage approvals', () => {
  it('numbers requests from the counter and allows one pending request per binding', async () => {
    const storage = makeStorage()
    const first = await storage.approvals.create(
      approvalInput(HASH_A),
      auditEntry({ kind: 'approval', approvalEvent: 'created', channel: 'agent', toolName: null }),
    )
    expect(first).toEqual({
      ...approvalInput(HASH_A),
      id: 'AP0001',
      status: 'pending',
      decidedAt: null,
      approverChannel: null,
      failureReasons: [],
      invalidatedBy: null,
    })
    // A second connection hits the partial unique index: no row, no audit, no number used.
    const other = makeStorage()
    await expect(
      other.approvals.create(approvalInput(HASH_A), auditEntry({ kind: 'approval', approvalEvent: 'created' })),
    ).rejects.toMatchObject({ constraint: 'approval_pending_exists', message: expect.stringContaining('AP0001') })
    expect((await other.agentAudit.list({ limit: 10 })).items).toHaveLength(1)
    expect((await other.approvals.create(approvalInput(HASH_B))).id).toBe('AP0002')
    expect((await storage.approvals.findPendingByBinding(HASH_A))?.id).toBe('AP0001')

    await storage.approvals.transition('AP0001', ['pending'], 'rejected', { decidedAt: T0 })
    expect(await storage.approvals.findPendingByBinding(HASH_A)).toBeNull()
    expect((await storage.approvals.create(approvalInput(HASH_A))).id).toBe('AP0003')
    // Moving a final request back to pending while another is pending is refused.
    await expect(storage.approvals.transition('AP0001', ['rejected'], 'pending')).rejects.toMatchObject({
      constraint: 'approval_pending_exists',
    })
    expect((await storage.approvals.get('AP0001'))?.status).toBe('rejected')
  })

  it('round-trips a promotion binding and a null client', async () => {
    const storage = makeStorage()
    const input = approvalInput(HASH_A, {
      kind: 'promotion',
      clientIdentity: null,
      agentJobId: 'job_x',
      binding: {
        ...approvalInput().binding,
        promotion: { projectId: 'p1', promotionId: 'P0001', branchCommit: 'abc123' },
      },
    })
    const created = await storage.approvals.create(input)
    expect(await storage.approvals.get(created.id)).toMatchObject({
      kind: 'promotion',
      binding: input.binding,
      clientIdentity: null,
      agentJobId: 'job_x',
    })
  })

  it('transition is compare-and-set and writes its audit entry with the change', async () => {
    const storage = makeStorage()
    await storage.approvals.create(
      approvalInput(),
      auditEntry({ kind: 'approval', approvalEvent: 'created', channel: 'agent', toolName: null }),
    )
    expect(await storage.approvals.transition('AP0001', ['approved'], 'consumed')).toBeNull()
    expect(await storage.approvals.transition('missing', ['pending'], 'approved')).toBeNull()
    const approved = await storage.approvals.transition(
      'AP0001',
      ['pending'],
      'approved',
      { decidedAt: T0, approverChannel: 'ui', approverClient: null },
      auditEntry({ kind: 'approval', approvalEvent: 'approved', channel: 'ui', toolName: null }),
    )
    expect(approved).toMatchObject({ status: 'approved', decidedAt: T0, approverChannel: 'ui' })
    const failed = await storage.approvals.transition('AP0001', ['approved'], 'failed_to_start', {
      failureReasons: ['gate'],
    })
    // Fields left out of the patch keep their values.
    expect(failed).toMatchObject({ status: 'failed_to_start', decidedAt: T0, failureReasons: ['gate'] })

    const { items } = await storage.agentAudit.list({ kind: 'approval', limit: 10 })
    expect(items.map((e) => [e.approvalEvent, e.approvalId])).toEqual([
      ['approved', 'AP0001'],
      ['created', 'AP0001'],
    ])
  })

  it('does not change the status when the audit entry is invalid', async () => {
    const storage = makeStorage()
    await storage.approvals.create(approvalInput())
    await expect(
      storage.approvals.transition('AP0001', ['pending'], 'canceled', {}, auditEntry({ argumentsJson: '{' })),
    ).rejects.toMatchObject({ constraint: 'agent_value_invalid' })
    expect((await storage.approvals.get('AP0001'))?.status).toBe('pending')
    expect((await storage.agentAudit.list({ limit: 10 })).items).toEqual([])
  })

  it('lists newest first with filters and finds pending requests due for expiry', async () => {
    const storage = makeStorage()
    await storage.approvals.create(approvalInput(HASH_A))
    await storage.approvals.create(
      approvalInput(HASH_B, { requestedAt: '2025-01-01T01:00:00.000Z', expiresAt: '2025-01-02T01:00:00.000Z' }),
    )
    expect((await storage.approvals.list()).map((a) => a.id)).toEqual(['AP0002', 'AP0001'])
    expect((await storage.approvals.list({ limit: 1 })).map((a) => a.id)).toEqual(['AP0002'])
    expect((await storage.approvals.list({ status: ['pending'], deploymentId: 'dep-1' })).length).toBe(2)
    expect(await storage.approvals.list({ status: [] })).toEqual([])
    expect(await storage.approvals.list({ deploymentId: 'other' })).toEqual([])
    const due = await storage.approvals.dueForExpiry('2025-01-02T00:00:00.000Z')
    expect(due.map((a) => a.id)).toEqual(['AP0001'])
  })
})

describe('SqliteStorage idempotency', () => {
  const later = (ms: number) => new Date(Date.parse(T0) + ms).toISOString()

  it('runs new, then in_flight, replay, and conflict across connections', async () => {
    const a = makeStorage().idempotency
    const b = makeStorage().idempotency
    expect(await a.begin('k1', 'deploy', HASH_A, T0)).toEqual({ state: 'new' })
    expect(await b.begin('k1', 'deploy', HASH_A, later(1000))).toEqual({ state: 'in_flight' })
    await a.complete('k1', { isError: false, text: 'done', structuredContent: { a: 1 } }, later(2000))
    expect(await b.begin('k1', 'deploy', HASH_A, later(3000))).toEqual({
      state: 'replay',
      result: { isError: false, text: 'done', structuredContent: { a: 1 } },
    })
    expect(await b.begin('k1', 'deploy', HASH_B, later(3000))).toEqual({ state: 'conflict' })
    expect(await b.begin('k1', 'queue', HASH_A, later(3000))).toEqual({ state: 'conflict' })
    expect(await a.get('k1')).toMatchObject({ state: 'done', completedAt: later(2000) })
  })

  it('release lets a retry run again, and stale or expired rows count as absent', async () => {
    const idem = makeStorage().idempotency
    await idem.begin('k1', 'deploy', HASH_A, T0)
    await idem.release('k1')
    expect(await idem.get('k1')).toBeNull()
    await idem.begin('k1', 'deploy', HASH_A, T0)
    expect(await idem.begin('k1', 'deploy', HASH_A, later(120_000))).toEqual({ state: 'in_flight' })
    expect(await idem.begin('k1', 'deploy', HASH_A, later(120_001))).toEqual({ state: 'new' })
    expect(await idem.get('k1')).toMatchObject({ state: 'running', createdAt: later(120_001) })

    await idem.begin('k2', 'deploy', HASH_A, T0)
    await idem.complete('k2', { isError: false, text: 'x', structuredContent: {} }, T0)
    await idem.release('k2')
    expect((await idem.get('k2'))?.state).toBe('done')
    expect(await idem.begin('k2', 'other', HASH_B, later(24 * 3_600_000 + 1))).toEqual({ state: 'new' })
    expect(await idem.get('k2')).toMatchObject({ toolName: 'other', state: 'running', result: null })
  })

  it('purges strictly older rows and rejects bad keys', async () => {
    const idem = makeStorage().idempotency
    await idem.begin('old', 't', HASH_A, T0)
    await idem.begin('edge', 't', HASH_A, later(1000))
    expect(await idem.purgeOlderThan(later(1000))).toBe(1)
    expect(await idem.get('edge')).not.toBeNull()
    await expect(idem.begin('', 't', HASH_A, T0)).rejects.toMatchObject({ constraint: 'agent_value_invalid' })
    await expect(idem.begin('k'.repeat(129), 't', HASH_A, T0)).rejects.toMatchObject({
      constraint: 'agent_value_invalid',
    })
  })
})

describe('SqliteStorage agentAudit', () => {
  it('lists newest first with filters and a cursor that covers each match once', async () => {
    const storage = makeStorage()
    for (let i = 0; i < 5; i++) {
      await storage.agentAudit.append(
        auditEntry({
          at: `2025-01-0${i + 1}T00:00:00.000Z`,
          toolName: i % 2 === 0 ? 'deploy' : 'list_deployments',
          deploymentId: i === 4 ? 'dep-9' : null,
          jobId: i === 1 ? 'job-1' : null,
          environmentIds: i === 0 ? ['e1', 'e2'] : [],
        }),
      )
    }
    const first = await storage.agentAudit.list({ tool: 'deploy', limit: 2 })
    expect(first.items.map((e) => e.id)).toEqual([5, 3])
    expect(first.nextCursor).toBe('3')
    const second = await storage.agentAudit.list({ tool: 'deploy', limit: 2, cursor: first.nextCursor! })
    expect(second.items.map((e) => e.id)).toEqual([1])
    expect(second.items[0]).toEqual({
      ...auditEntry({ toolName: 'deploy', environmentIds: ['e1', 'e2'] }),
      id: 1,
    })
    expect(second.nextCursor).toBeNull()

    const ranged = await storage.agentAudit.list({
      since: '2025-01-02T00:00:00.000Z',
      until: '2025-01-03T00:00:00.000Z',
      limit: 10,
    })
    expect(ranged.items.map((e) => e.id)).toEqual([3, 2])
    expect((await storage.agentAudit.list({ relatedId: 'dep-9', limit: 10 })).items.map((e) => e.id)).toEqual([5])
    expect((await storage.agentAudit.list({ relatedId: 'job-1', limit: 10 })).items.map((e) => e.id)).toEqual([2])
    await expect(storage.agentAudit.list({ cursor: 'x', limit: 1 })).rejects.toMatchObject({
      constraint: 'agent_value_invalid',
    })
  })

  it('purges entries with at < cutoff only and never reuses ids', async () => {
    const storage = makeStorage()
    await storage.agentAudit.append(auditEntry({ at: '2025-01-01T00:00:00.000Z' }))
    await storage.agentAudit.append(auditEntry({ at: '2025-01-02T00:00:00.000Z' }))
    await storage.agentAudit.append(auditEntry({ at: '2025-01-03T00:00:00.000Z' }))
    expect(await storage.agentAudit.purgeOlderThan('2025-01-02T00:00:00.000Z')).toBe(1)
    expect(await storage.agentAudit.purgeOlderThan('2025-01-04T00:00:00.000Z')).toBe(2)
    expect((await storage.agentAudit.append(auditEntry())).id).toBe(4)
  })

  it('rejects arguments that are not JSON or above 4096 bytes', async () => {
    const storage = makeStorage()
    await expect(storage.agentAudit.append(auditEntry({ argumentsJson: 'nope' }))).rejects.toMatchObject({
      constraint: 'agent_value_invalid',
    })
    const big = JSON.stringify({ s: 'é'.repeat(2100) })
    await expect(storage.agentAudit.append(auditEntry({ argumentsJson: big }))).rejects.toMatchObject({
      constraint: 'agent_value_invalid',
    })
  })
})

describe('SqliteStorage agentJobs', () => {
  it('creates, updates, heartbeats only for the owner, and purges finished jobs', async () => {
    const storage = makeStorage(() => new Date('2025-01-03T00:00:00.000Z'))
    const job = await storage.agentJobs.create(jobInput({ deploymentId: 'dep-1', progress: { done: 1, total: null } }))
    expect(job).toEqual({ ...jobInput({ deploymentId: 'dep-1', progress: { done: 1, total: null } }), updatedAt: T0 })
    await expect(storage.agentJobs.create(jobInput())).rejects.toMatchObject({ constraint: 'agent_job_exists' })
    await storage.agentJobs.heartbeat(job.id, 'someone-else', 9000)
    expect((await storage.agentJobs.get(job.id))?.heartbeatAt).toBe(1000)
    await storage.agentJobs.heartbeat(job.id, 'owner-1', 9000)
    const beat = await storage.agentJobs.get(job.id)
    expect(beat).toMatchObject({ heartbeatAt: 9000, updatedAt: T0 })
    expect((await storage.agentJobs.listActive()).map((j) => j.id)).toEqual([job.id])
    expect((await storage.agentJobs.findByDeployment('dep-1')).map((j) => j.id)).toEqual([job.id])

    const done = await storage.agentJobs.update(job.id, {
      storedStatus: 'succeeded',
      phase: 'done',
      result: { files: 3 },
      cancelRequested: true,
      finishedAt: '2025-01-02T00:00:00.000Z',
    })
    expect(done).toMatchObject({
      storedStatus: 'succeeded',
      result: { files: 3 },
      cancelRequested: true,
      progress: { done: 1, total: null },
      updatedAt: '2025-01-03T00:00:00.000Z',
    })
    expect(await storage.agentJobs.update('missing', { phase: 'done' })).toBeNull()
    expect(await storage.agentJobs.listActive()).toEqual([])
    expect(await storage.agentJobs.purgeFinishedOlderThan('2025-01-02T00:00:00.000Z')).toBe(0)
    expect(await storage.agentJobs.purgeFinishedOlderThan('2025-01-02T00:00:00.001Z')).toBe(1)
  })

  it('rejects a result above 16 KB and keeps the row', async () => {
    const storage = makeStorage()
    await storage.agentJobs.create(jobInput())
    await expect(
      storage.agentJobs.update('job_aaaaaaaaaaaa', { result: { s: 'x'.repeat(16_400) } }),
    ).rejects.toMatchObject({ constraint: 'agent_value_invalid' })
    expect((await storage.agentJobs.get('job_aaaaaaaaaaaa'))?.result).toBeNull()
  })
})

describe('SqliteStorage agentOrigins and agentSessions', () => {
  it('records the first Client_Identity per entity and ignores calls without one', async () => {
    const storage = makeStorage()
    await storage.agentOrigins.record('deployment', '', 'd1', { name: 'claude', version: '1' }, 's1')
    await storage.agentOrigins.record('deployment', '', 'd1', { name: 'codex', version: '2' }, 's2')
    await storage.agentOrigins.record('deployment', '', 'd2', null, null)
    const found = await storage.agentOrigins.get('deployment', '', ['d1', 'd2'])
    expect([...found]).toEqual([['d1', { name: 'claude', version: '1' }]])
    expect((await storage.agentOrigins.get('story', '', ['d1'])).size).toBe(0)
  })

  it('lists sessions whose heartbeat is within maxAge and purges the rest', async () => {
    const storage = makeStorage()
    const row = { transport: 'stdio' as const, clientName: 'claude', clientVersion: '1', ownerId: 'o1', startedAt: T0 }
    await storage.agentSessions.upsert({ ...row, sessionId: 'live', heartbeatAt: 70_000 })
    await storage.agentSessions.upsert({ ...row, sessionId: 'stale', heartbeatAt: 10_000 })
    await storage.agentSessions.heartbeat('stale', 39_999)
    expect(await storage.agentSessions.listLive(100_000, 30_000)).toEqual([
      { ...row, sessionId: 'live', heartbeatAt: 70_000 },
    ])
    expect(await storage.agentSessions.purgeStale(100_000, 30_000)).toBe(1)
    await storage.agentSessions.remove('live')
    expect(await storage.agentSessions.listLive(100_000, 30_000)).toEqual([])
  })
})

describe('SqliteStorage monitorLease', () => {
  const lease = (ownerId: string, now: number) => ({ ownerId, ownerKind: 'web' as const, pid: 1, now, ttlMs: 15_000 })

  it('has one owner across connections: free, expired, or mine', async () => {
    const a = makeStorage().monitorLease
    const b = makeStorage().monitorLease
    expect(await a.acquireOrRenew(lease('a', 0))).toBe(true)
    expect(await b.acquireOrRenew(lease('b', 14_999))).toBe(false)
    expect(await a.acquireOrRenew(lease('a', 5_000))).toBe(true)
    expect(await b.get()).toEqual({
      ownerId: 'a',
      ownerKind: 'web',
      pid: 1,
      acquiredAt: 0,
      renewedAt: 5_000,
      expiresAt: 20_000,
    })
    expect(await b.acquireOrRenew(lease('b', 19_999))).toBe(false)
    expect(await b.acquireOrRenew({ ...lease('b', 20_000), ownerKind: 'mcp-stdio', pid: 2 })).toBe(true)
    expect(await a.get()).toMatchObject({ ownerId: 'b', ownerKind: 'mcp-stdio', pid: 2, acquiredAt: 20_000 })
    expect(await a.acquireOrRenew(lease('a', 21_000))).toBe(false)
    await a.release('a')
    expect((await b.get())?.ownerId).toBe('b')
    await b.release('b')
    expect(await a.get()).toBeNull()
  })
})

describe('SqliteStorage projectLocks', () => {
  const take = (holderId: string, now: number) => ({
    projectId: 'p1',
    holderId,
    operation: `op-${holderId}`,
    now,
    ttlMs: 60_000,
  })

  it('treats an expired row as free and names the holder when busy', async () => {
    const locks = makeStorage().projectLocks
    const other = makeStorage().projectLocks
    expect(await locks.acquire(take('h1', 0))).toEqual({ ok: true })
    expect(await other.acquire(take('h2', 1_000))).toEqual({
      ok: false,
      heldBy: { operation: 'op-h1', since: new Date(0).toISOString() },
    })
    // The same holder may take it again and keeps its acquired time.
    expect(await locks.acquire(take('h1', 2_000))).toEqual({ ok: true })
    expect(await locks.holder('p1', 2_000)).toEqual({ operation: 'op-h1', since: new Date(0).toISOString() })
    expect(await other.renew('p1', 'h2', 1_000, 60_000)).toBe(false)
    expect(await locks.renew('p1', 'h1', 30_000, 60_000)).toBe(true)
    expect(await other.holder('p1', 89_999)).toMatchObject({ operation: 'op-h1' })
    expect(await other.holder('p1', 90_000)).toBeNull()
    expect(await other.acquire(take('h2', 90_000))).toEqual({ ok: true })
    await locks.release('p1', 'h1') // not the holder any more
    expect(await locks.holder('p1', 90_001)).toEqual({ operation: 'op-h2', since: new Date(90_000).toISOString() })
    await other.release('p1', 'h2')
    expect(await locks.holder('p1', 90_001)).toBeNull()
    expect(await locks.renew('p1', 'h2', 90_001, 60_000)).toBe(false)
  })
})

describe('SqliteStorage sampleJobs', () => {
  it('keeps the first cancellation time and shares it across connections', async () => {
    const a = makeStorage().sampleJobs
    const b = makeStorage().sampleJobs
    expect(await a.getCanceledAt('j1')).toBeNull()
    await a.setCanceled('j1', 100)
    await b.setCanceled('j1', 200)
    expect(await b.getCanceledAt('j1')).toBe(100)
  })
})

describe('SqliteStorage changeFeed', () => {
  it('is fed by the approval and job triggers and purges strictly older rows', async () => {
    const storage = makeStorage()
    expect(await storage.changeFeed.currentSeq()).toBe(0)
    await storage.approvals.create(approvalInput())
    await storage.agentJobs.create(jobInput())
    await storage.approvals.transition('AP0001', ['pending'], 'canceled')
    // A refused compare-and-set writes nothing, so it feeds nothing.
    await storage.approvals.transition('AP0001', ['pending'], 'canceled')
    expect(await storage.changeFeed.since(0)).toEqual([
      { entity: 'job', entityId: 'job_aaaaaaaaaaaa', seq: 2 },
      { entity: 'approval', entityId: 'AP0001', seq: 3 },
    ])
    expect(await storage.changeFeed.currentSeq()).toBe(3)
    expect(await storage.changeFeed.purgeOlderThan(3)).toBe(1)
    expect(await storage.changeFeed.purgeOlderThan(100)).toBe(1)
    expect(await storage.changeFeed.currentSeq()).toBe(0)
  })
})
