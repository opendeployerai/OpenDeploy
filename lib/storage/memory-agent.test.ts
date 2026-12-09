import { describe, expect, it } from 'vitest'
import type { NewApprovalRequest } from '../../mcp/approvals/service'
import type { NewAuditEntry } from '../../mcp/audit'
import type { NewAgentJob } from '../../mcp/jobs/service'
import { MemoryStorage } from './memory'
import type { NewEnvironment } from './types'

const HASH_A = 'a'.repeat(64)
const HASH_B = 'b'.repeat(64)
const T0 = '2025-01-01T00:00:00.000Z'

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

function envInput(label: string, username: string): NewEnvironment {
  return { label, username, mode: 'cli', alias: null, orgType: 'sandbox', instanceUrl: null }
}

describe('MemoryStorage agentSettings', () => {
  it('defaults every switch off with 90 days retention', async () => {
    const storage = new MemoryStorage()
    expect(await storage.agentSettings.get()).toEqual({
      enabled: false,
      httpEnabled: false,
      elicitationApproval: false,
      auditRetentionDays: 90,
    })
  })

  it('accepts 1 and 3650 days and rejects values outside the range, keeping the stored value', async () => {
    const storage = new MemoryStorage()
    expect((await storage.agentSettings.set({ auditRetentionDays: 1 })).auditRetentionDays).toBe(1)
    expect((await storage.agentSettings.set({ auditRetentionDays: 3650 })).auditRetentionDays).toBe(3650)
    for (const bad of [0, 3651, 1.5, -1]) {
      await expect(
        storage.agentSettings.set({ enabled: true, auditRetentionDays: bad }),
      ).rejects.toMatchObject({ constraint: 'audit_retention_range' })
    }
    expect(await storage.agentSettings.get()).toMatchObject({ enabled: false, auditRetentionDays: 3650 })
  })
})

describe('MemoryStorage accessLevels', () => {
  it('fillMissing sets only ids with no stored level', async () => {
    const storage = new MemoryStorage()
    await storage.accessLevels.set('environment', 'e1', 'read-only')
    expect(await storage.accessLevels.fillMissing('environment', ['e1', 'e2', 'e2'])).toEqual(['e2'])
    expect(await storage.accessLevels.get('environment', 'e1')).toBe('read-only')
    expect(await storage.accessLevels.get('environment', 'e2')).toBe('full-with-approval')
    expect(await storage.accessLevels.get('project', 'e2')).toBeNull()
    await storage.accessLevels.remove('environment', 'e1')
    expect(await storage.accessLevels.list()).toEqual([
      { scope: 'environment', scopeId: 'e2', level: 'full-with-approval' },
    ])
  })
})

describe('MemoryStorage mcpToken', () => {
  it('keeps createdAt and sets rotatedAt on replace', async () => {
    const storage = new MemoryStorage()
    expect(await storage.mcpToken.get()).toBeNull()
    await storage.mcpToken.replace(HASH_A, T0)
    await storage.mcpToken.replace(HASH_B, '2025-01-05T00:00:00.000Z')
    expect(await storage.mcpToken.get()).toEqual({
      hash: HASH_B,
      createdAt: T0,
      rotatedAt: '2025-01-05T00:00:00.000Z',
    })
    await expect(storage.mcpToken.replace('short', T0)).rejects.toMatchObject({
      constraint: 'agent_value_invalid',
    })
  })
})

describe('MemoryStorage approvals', () => {
  it('numbers requests AP0001, AP0002 and allows one pending request per binding', async () => {
    const storage = new MemoryStorage()
    const first = await storage.approvals.create(approvalInput(HASH_A))
    expect(first).toMatchObject({ id: 'AP0001', status: 'pending', failureReasons: [] })
    await expect(storage.approvals.create(approvalInput(HASH_A))).rejects.toMatchObject({
      constraint: 'approval_pending_exists',
    })
    // A refused insert does not use up a number.
    const second = await storage.approvals.create(approvalInput(HASH_B))
    expect(second.id).toBe('AP0002')
    expect((await storage.approvals.findPendingByBinding(HASH_A))?.id).toBe('AP0001')

    // Once the first is final, the same binding can be requested again.
    await storage.approvals.transition('AP0001', ['pending'], 'rejected', { decidedAt: T0 })
    expect(await storage.approvals.findPendingByBinding(HASH_A)).toBeNull()
    expect((await storage.approvals.create(approvalInput(HASH_A))).id).toBe('AP0003')
  })

  it('transition is compare-and-set and writes its audit entry with the change', async () => {
    const storage = new MemoryStorage()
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
      { decidedAt: T0, approverChannel: 'ui' },
      auditEntry({ kind: 'approval', approvalEvent: 'approved', channel: 'ui', toolName: null }),
    )
    expect(approved).toMatchObject({ status: 'approved', decidedAt: T0, approverChannel: 'ui' })
    expect(await storage.approvals.transition('AP0001', ['pending'], 'rejected')).toBeNull()

    const { items } = await storage.agentAudit.list({ kind: 'approval', limit: 10 })
    expect(items.map((e) => [e.approvalEvent, e.approvalId])).toEqual([
      ['approved', 'AP0001'],
      ['created', 'AP0001'],
    ])
  })

  it('does not change the status when the audit entry is invalid', async () => {
    const storage = new MemoryStorage()
    await storage.approvals.create(approvalInput())
    await expect(
      storage.approvals.transition('AP0001', ['pending'], 'canceled', {}, auditEntry({ argumentsJson: '{' })),
    ).rejects.toMatchObject({ constraint: 'agent_value_invalid' })
    expect((await storage.approvals.get('AP0001'))?.status).toBe('pending')
    expect((await storage.agentAudit.list({ limit: 10 })).items).toEqual([])
  })

  it('lists newest first with filters and finds pending requests due for expiry', async () => {
    const storage = new MemoryStorage()
    await storage.approvals.create(approvalInput(HASH_A, { expiresAt: '2025-01-02T00:00:00.000Z' }))
    await storage.approvals.create(
      approvalInput(HASH_B, {
        requestedAt: '2025-01-01T01:00:00.000Z',
        expiresAt: '2025-01-02T01:00:00.000Z',
      }),
    )
    expect((await storage.approvals.list()).map((a) => a.id)).toEqual(['AP0002', 'AP0001'])
    expect((await storage.approvals.list({ limit: 1 })).map((a) => a.id)).toEqual(['AP0002'])
    expect(await storage.approvals.list({ deploymentId: 'other' })).toEqual([])
    const due = await storage.approvals.dueForExpiry('2025-01-02T00:00:00.000Z')
    expect(due.map((a) => a.id)).toEqual(['AP0001'])
  })
})

describe('MemoryStorage idempotency', () => {
  const later = (ms: number) => new Date(Date.parse(T0) + ms).toISOString()

  it('runs new, then in_flight, replay, and conflict', async () => {
    const storage = new MemoryStorage()
    const idem = storage.idempotency
    expect(await idem.begin('k1', 'deploy', HASH_A, T0)).toEqual({ state: 'new' })
    expect(await idem.begin('k1', 'deploy', HASH_A, later(1000))).toEqual({ state: 'in_flight' })
    await idem.complete('k1', { isError: false, text: 'done', structuredContent: { a: 1 } }, later(2000))
    expect(await idem.begin('k1', 'deploy', HASH_A, later(3000))).toEqual({
      state: 'replay',
      result: { isError: false, text: 'done', structuredContent: { a: 1 } },
    })
    expect(await idem.begin('k1', 'deploy', HASH_B, later(3000))).toEqual({ state: 'conflict' })
    expect(await idem.begin('k1', 'queue', HASH_A, later(3000))).toEqual({ state: 'conflict' })
  })

  it('release lets a retry run again, and stale or expired rows count as absent', async () => {
    const storage = new MemoryStorage()
    const idem = storage.idempotency
    await idem.begin('k1', 'deploy', HASH_A, T0)
    await idem.release('k1')
    expect(await idem.get('k1')).toBeNull()
    await idem.begin('k1', 'deploy', HASH_A, T0)
    expect(await idem.begin('k1', 'deploy', HASH_A, later(120_001))).toEqual({ state: 'new' })

    await idem.begin('k2', 'deploy', HASH_A, T0)
    await idem.complete('k2', { isError: false, text: 'x', structuredContent: {} }, T0)
    await idem.release('k2') // only running rows are released
    expect((await idem.get('k2'))?.state).toBe('done')
    expect(await idem.begin('k2', 'other', HASH_B, later(24 * 3_600_000 + 1))).toEqual({ state: 'new' })
  })

  it('purges rows strictly older than the cutoff', async () => {
    const storage = new MemoryStorage()
    await storage.idempotency.begin('old', 't', HASH_A, T0)
    await storage.idempotency.begin('edge', 't', HASH_A, later(1000))
    expect(await storage.idempotency.purgeOlderThan(later(1000))).toBe(1)
    expect(await storage.idempotency.get('edge')).not.toBeNull()
  })

  it('rejects keys outside 1 to 128 characters', async () => {
    const storage = new MemoryStorage()
    await expect(storage.idempotency.begin('', 't', HASH_A, T0)).rejects.toMatchObject({
      constraint: 'agent_value_invalid',
    })
    await expect(storage.idempotency.begin('k'.repeat(129), 't', HASH_A, T0)).rejects.toMatchObject({
      constraint: 'agent_value_invalid',
    })
  })
})

describe('MemoryStorage agentAudit', () => {
  it('lists newest first with filters and a cursor that covers each match once', async () => {
    const storage = new MemoryStorage()
    for (let i = 0; i < 5; i++) {
      await storage.agentAudit.append(
        auditEntry({
          at: `2025-01-0${i + 1}T00:00:00.000Z`,
          toolName: i % 2 === 0 ? 'deploy' : 'list_deployments',
          deploymentId: i === 4 ? 'dep-9' : null,
        }),
      )
    }
    const first = await storage.agentAudit.list({ tool: 'deploy', limit: 2 })
    expect(first.items.map((e) => e.id)).toEqual([5, 3])
    expect(first.nextCursor).toBe('3')
    const second = await storage.agentAudit.list({ tool: 'deploy', limit: 2, cursor: first.nextCursor! })
    expect(second.items.map((e) => e.id)).toEqual([1])
    expect(second.nextCursor).toBeNull()

    const ranged = await storage.agentAudit.list({
      since: '2025-01-02T00:00:00.000Z',
      until: '2025-01-03T00:00:00.000Z',
      limit: 10,
    })
    expect(ranged.items.map((e) => e.id)).toEqual([3, 2])
    expect((await storage.agentAudit.list({ relatedId: 'dep-9', limit: 10 })).items.map((e) => e.id)).toEqual([5])
  })

  it('purges entries with at < cutoff only and never reuses ids', async () => {
    const storage = new MemoryStorage()
    await storage.agentAudit.append(auditEntry({ at: '2025-01-01T00:00:00.000Z' }))
    await storage.agentAudit.append(auditEntry({ at: '2025-01-02T00:00:00.000Z' }))
    expect(await storage.agentAudit.purgeOlderThan('2025-01-02T00:00:00.000Z')).toBe(1)
    const next = await storage.agentAudit.append(auditEntry())
    expect(next.id).toBe(3)
    expect((await storage.agentAudit.list({ limit: 10 })).items.map((e) => e.id)).toEqual([3, 2])
  })

  it('rejects arguments that are not JSON or above 4096 bytes', async () => {
    const storage = new MemoryStorage()
    await expect(storage.agentAudit.append(auditEntry({ argumentsJson: 'nope' }))).rejects.toMatchObject({
      constraint: 'agent_value_invalid',
    })
    const big = JSON.stringify({ s: 'é'.repeat(2100) })
    await expect(storage.agentAudit.append(auditEntry({ argumentsJson: big }))).rejects.toMatchObject({
      constraint: 'agent_value_invalid',
    })
  })
})

describe('MemoryStorage agentJobs', () => {
  it('creates, updates, heartbeats only for the owner, and purges finished jobs', async () => {
    const storage = new MemoryStorage({ now: () => new Date('2025-01-03T00:00:00.000Z') })
    const job = await storage.agentJobs.create(jobInput({ deploymentId: 'dep-1' }))
    expect(job.updatedAt).toBe(T0)
    await expect(storage.agentJobs.create(jobInput())).rejects.toMatchObject({
      constraint: 'agent_job_exists',
    })
    await storage.agentJobs.heartbeat(job.id, 'someone-else', 9000)
    expect((await storage.agentJobs.get(job.id))?.heartbeatAt).toBe(1000)
    await storage.agentJobs.heartbeat(job.id, 'owner-1', 9000)
    expect((await storage.agentJobs.get(job.id))?.heartbeatAt).toBe(9000)
    expect((await storage.agentJobs.listActive()).map((j) => j.id)).toEqual([job.id])
    expect((await storage.agentJobs.findByDeployment('dep-1')).map((j) => j.id)).toEqual([job.id])

    const done = await storage.agentJobs.update(job.id, {
      storedStatus: 'succeeded',
      phase: 'done',
      finishedAt: '2025-01-02T00:00:00.000Z',
    })
    expect(done).toMatchObject({ storedStatus: 'succeeded', updatedAt: '2025-01-03T00:00:00.000Z' })
    expect(await storage.agentJobs.update('missing', { phase: 'done' })).toBeNull()
    expect(await storage.agentJobs.listActive()).toEqual([])
    expect(await storage.agentJobs.purgeFinishedOlderThan('2025-01-02T00:00:00.000Z')).toBe(0)
    expect(await storage.agentJobs.purgeFinishedOlderThan('2025-01-02T00:00:00.001Z')).toBe(1)
  })

  it('rejects a result above 16 KB', async () => {
    const storage = new MemoryStorage()
    await storage.agentJobs.create(jobInput())
    await expect(
      storage.agentJobs.update('job_aaaaaaaaaaaa', { result: { s: 'x'.repeat(16_400) } }),
    ).rejects.toMatchObject({ constraint: 'agent_value_invalid' })
  })
})

describe('MemoryStorage agentOrigins and agentSessions', () => {
  it('records the first Client_Identity per entity and ignores calls without one', async () => {
    const storage = new MemoryStorage()
    await storage.agentOrigins.record('deployment', '', 'd1', { name: 'claude', version: '1' }, 's1')
    await storage.agentOrigins.record('deployment', '', 'd1', { name: 'codex', version: '2' }, 's2')
    await storage.agentOrigins.record('deployment', '', 'd2', null, null)
    const found = await storage.agentOrigins.get('deployment', '', ['d1', 'd2'])
    expect([...found]).toEqual([['d1', { name: 'claude', version: '1' }]])
    expect((await storage.agentOrigins.get('story', '', ['d1'])).size).toBe(0)
  })

  it('lists sessions whose heartbeat is within maxAge and purges the rest', async () => {
    const storage = new MemoryStorage()
    const row = {
      transport: 'stdio' as const,
      clientName: 'claude',
      clientVersion: '1',
      ownerId: 'o1',
      startedAt: T0,
    }
    await storage.agentSessions.upsert({ ...row, sessionId: 'live', heartbeatAt: 70_000 })
    await storage.agentSessions.upsert({ ...row, sessionId: 'stale', heartbeatAt: 10_000 })
    await storage.agentSessions.heartbeat('stale', 69_999)
    await storage.agentSessions.heartbeat('stale', 39_999)
    expect((await storage.agentSessions.listLive(100_000, 30_000)).map((s) => s.sessionId)).toEqual(['live'])
    expect(await storage.agentSessions.purgeStale(100_000, 30_000)).toBe(1)
    await storage.agentSessions.remove('live')
    expect(await storage.agentSessions.listLive(100_000, 30_000)).toEqual([])
  })
})

describe('MemoryStorage monitorLease', () => {
  const lease = (ownerId: string, now: number) => ({
    ownerId,
    ownerKind: 'web' as const,
    pid: 1,
    now,
    ttlMs: 15_000,
  })

  it('is acquired when free, expired, or already mine', async () => {
    const storage = new MemoryStorage()
    expect(await storage.monitorLease.acquireOrRenew(lease('a', 0))).toBe(true)
    expect(await storage.monitorLease.acquireOrRenew(lease('b', 14_999))).toBe(false)
    expect(await storage.monitorLease.acquireOrRenew(lease('a', 5_000))).toBe(true)
    expect(await storage.monitorLease.get()).toMatchObject({
      ownerId: 'a',
      acquiredAt: 0,
      renewedAt: 5_000,
      expiresAt: 20_000,
    })
    expect(await storage.monitorLease.acquireOrRenew(lease('b', 19_999))).toBe(false)
    expect(await storage.monitorLease.acquireOrRenew(lease('b', 20_000))).toBe(true)
    expect(await storage.monitorLease.get()).toMatchObject({ ownerId: 'b', acquiredAt: 20_000 })
    await storage.monitorLease.release('a')
    expect((await storage.monitorLease.get())?.ownerId).toBe('b')
    await storage.monitorLease.release('b')
    expect(await storage.monitorLease.get()).toBeNull()
  })
})

describe('MemoryStorage projectLocks', () => {
  const take = (holderId: string, now: number) => ({
    projectId: 'p1',
    holderId,
    operation: `op-${holderId}`,
    now,
    ttlMs: 60_000,
  })

  it('treats an expired row as free and names the holder when busy', async () => {
    const storage = new MemoryStorage()
    expect(await storage.projectLocks.acquire(take('h1', 0))).toEqual({ ok: true })
    expect(await storage.projectLocks.acquire(take('h2', 1_000))).toEqual({
      ok: false,
      heldBy: { operation: 'op-h1', since: new Date(0).toISOString() },
    })
    expect(await storage.projectLocks.renew('p1', 'h2', 1_000, 60_000)).toBe(false)
    expect(await storage.projectLocks.renew('p1', 'h1', 30_000, 60_000)).toBe(true)
    expect(await storage.projectLocks.holder('p1', 89_999)).toMatchObject({ operation: 'op-h1' })
    expect(await storage.projectLocks.holder('p1', 90_000)).toBeNull()
    expect(await storage.projectLocks.acquire(take('h2', 90_000))).toEqual({ ok: true })
    await storage.projectLocks.release('p1', 'h1') // not the holder any more
    expect(await storage.projectLocks.holder('p1', 90_001)).toMatchObject({ operation: 'op-h2' })
    await storage.projectLocks.release('p1', 'h2')
    expect(await storage.projectLocks.holder('p1', 90_001)).toBeNull()
  })
})

describe('MemoryStorage sampleJobs', () => {
  it('keeps the first cancellation time', async () => {
    const storage = new MemoryStorage()
    expect(await storage.sampleJobs.getCanceledAt('j1')).toBeNull()
    await storage.sampleJobs.setCanceled('j1', 100)
    await storage.sampleJobs.setCanceled('j1', 200)
    expect(await storage.sampleJobs.getCanceledAt('j1')).toBe(100)
  })
})

describe('MemoryStorage changeFeed', () => {
  it('is fed by deployment, approval, job, promotion, run, and pipeline writes', async () => {
    const storage = new MemoryStorage()
    expect(await storage.changeFeed.currentSeq()).toBe(0)
    const dev = await storage.environments.create(envInput('Dev', 'dev@example.com'))
    const qa = await storage.environments.create(envInput('QA', 'qa@example.com'))
    const deployment = await storage.deployments.create({
      mode: 'cli',
      name: 'D',
      sourceEnvId: dev.id,
      targetEnvId: qa.id,
      sourceUsername: dev.username,
      targetUsername: qa.username,
      sourceLabel: dev.label,
      targetLabel: qa.label,
      targetOrgType: qa.orgType,
      selectionHash: 'empty',
    })
    await storage.deployments.queue(deployment.id)
    // A refused compare-and-set writes nothing, so it feeds nothing.
    await storage.deployments.queue(deployment.id)
    await storage.approvals.create(approvalInput())
    await storage.agentJobs.create(jobInput())
    const project = await storage.projects.create({
      mode: 'cli',
      label: 'P',
      root: '/tmp/p',
      defaultPackageDir: 'force-app',
    })
    const pipeline = await storage.pipelines.save({
      projectId: project.id,
      mainBranch: 'main',
      stages: [
        { environmentId: dev.id, envBranch: 'dev' },
        { environmentId: qa.id, envBranch: 'qa' },
      ],
    })
    const promotion = await storage.promotions.create({
      projectId: project.id,
      sourceStageId: pipeline.stages[0].id,
      destStageId: pipeline.stages[1].id,
      storyIds: [],
      isBackPromotion: false,
      destEnvBranch: 'qa',
    })
    const run = await storage.pipelineRuns.create({
      promotionId: promotion.id,
      projectId: project.id,
      sourceStageId: pipeline.stages[0].id,
      destStageId: pipeline.stages[1].id,
      storyIds: [],
      branch: promotion.branch,
    })

    // deployment: create + queue = 2; approval 3; job 4; project 5..7; promotion 8; run 9
    expect(await storage.changeFeed.since(0)).toEqual([
      { entity: 'deployment', entityId: deployment.id, seq: 2 },
      { entity: 'approval', entityId: 'AP0001', seq: 3 },
      { entity: 'job', entityId: 'job_aaaaaaaaaaaa', seq: 4 },
      { entity: 'project', entityId: project.id, seq: 7 },
      { entity: 'promotion', entityId: `${project.id}:${promotion.id}`, seq: 8 },
      { entity: 'pipeline_run', entityId: run.id, seq: 9 },
    ])
    expect(await storage.changeFeed.currentSeq()).toBe(9)
    expect((await storage.changeFeed.since(7)).map((r) => r.seq)).toEqual([8, 9])

    // Purge is strict: seq 3 stays at cutoff 3.
    expect(await storage.changeFeed.purgeOlderThan(3)).toBe(1)
    expect((await storage.changeFeed.since(0))[0]).toMatchObject({ entity: 'approval', seq: 3 })
    // Purging everything resets the sequence, as max(seq) + 1 does in SQLite.
    expect(await storage.changeFeed.purgeOlderThan(100)).toBe(5)
    expect(await storage.changeFeed.currentSeq()).toBe(0)
  })
})
