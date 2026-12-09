// Shared contract suite for the agent namespaces (mcp-server spec, migration 4).
//
// Every case runs against MemoryStorage and against SqliteStorage on a
// temporary database file through agent-contract-harness.ts, with a clock that
// only moves when a case advances it. The last block runs whole sequences on
// both backends and compares every outcome and the final state.
//
// Requirements 4.3, 4.9, 4.12, 6.4, 16.7, 18.5, 23.7, 24.6.

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { IDEMPOTENCY_STALE_RUNNING_MS, IDEMPOTENCY_TTL_MS } from '../../mcp/idempotency'
import {
  AGENT_BACKEND_NAMES,
  CONTRACT_START_MS,
  HASH_A,
  HASH_B,
  HASH_C,
  approvalAuditEntry,
  approvalInput,
  auditEntry,
  jobInput,
  openAgentBackend,
  outcome,
  runAgentSequence,
  sessionRow,
  storedResult,
  type AgentBackend,
  type AgentStep,
  type ContractClock,
} from './agent-contract-harness'
import { StorageConstraintError } from './errors'
import { DEFAULT_AGENT_SETTINGS, type Storage } from './types'

const T0 = new Date(CONTRACT_START_MS).toISOString()

function iso(ms: number): string {
  return new Date(ms).toISOString()
}

describe.each(AGENT_BACKEND_NAMES)('%s agent storage contract', (name) => {
  let backend: AgentBackend
  let storage: Storage
  let clock: ContractClock

  beforeEach(() => {
    backend = openAgentBackend(name)
    storage = backend.storage
    clock = backend.clock
  })

  afterEach(() => backend.dispose())

  // --- Settings (R6.1, R23.4, R23.5) ------------------------------------------

  describe('agentSettings', () => {
    it('starts with every switch off and 90 days retention', async () => {
      expect(await storage.agentSettings.get()).toEqual(DEFAULT_AGENT_SETTINGS)
    })

    it('applies a partial patch and keeps the stored value when a patch is refused', async () => {
      expect(await storage.agentSettings.set({ enabled: true })).toEqual({
        ...DEFAULT_AGENT_SETTINGS,
        enabled: true,
      })
      await expect(
        storage.agentSettings.set({ httpEnabled: true, auditRetentionDays: 3651 }),
      ).rejects.toMatchObject({ constraint: 'audit_retention_range' })
      expect(await storage.agentSettings.get()).toEqual({ ...DEFAULT_AGENT_SETTINGS, enabled: true })
    })
  })

  // --- Access levels (R6.4, R6.5) ---------------------------------------------

  describe('accessLevels', () => {
    it('sets, overwrites, lists in scope and id order, and removes one level', async () => {
      await storage.accessLevels.set('project', 'p1', 'read-only')
      await storage.accessLevels.set('environment', 'e2', 'off')
      await storage.accessLevels.set('environment', 'e1', 'non-production')
      await storage.accessLevels.set('environment', 'e2', 'full-with-approval')

      expect(await storage.accessLevels.get('environment', 'e2')).toBe('full-with-approval')
      expect(await storage.accessLevels.get('project', 'e2')).toBeNull()
      expect(await storage.accessLevels.list()).toEqual([
        { scope: 'environment', scopeId: 'e1', level: 'non-production' },
        { scope: 'environment', scopeId: 'e2', level: 'full-with-approval' },
        { scope: 'project', scopeId: 'p1', level: 'read-only' },
      ])
      expect(await storage.accessLevels.list('project')).toEqual([
        { scope: 'project', scopeId: 'p1', level: 'read-only' },
      ])

      await storage.accessLevels.remove('environment', 'e1')
      await storage.accessLevels.remove('environment', 'missing')
      expect(await storage.accessLevels.get('environment', 'e1')).toBeNull()
      expect(await storage.accessLevels.list('environment')).toHaveLength(1)
    })

    it('fillMissing adds full-with-approval only where no level is stored', async () => {
      await storage.accessLevels.set('environment', 'e1', 'off')
      expect(await storage.accessLevels.fillMissing('environment', ['e1', 'e2', 'e2', 'e3'])).toEqual([
        'e2',
        'e3',
      ])
      expect(await storage.accessLevels.get('environment', 'e1')).toBe('off')
      expect(await storage.accessLevels.get('environment', 'e3')).toBe('full-with-approval')
    })
  })

  // --- MCP_Token (R3.2) --------------------------------------------------------

  describe('mcpToken', () => {
    it('replace stores the first hash, then keeps createdAt and sets rotatedAt', async () => {
      expect(await storage.mcpToken.get()).toBeNull()
      await storage.mcpToken.replace(HASH_A, T0)
      expect(await storage.mcpToken.get()).toEqual({ hash: HASH_A, createdAt: T0, rotatedAt: null })

      const later = iso(CONTRACT_START_MS + 60_000)
      await storage.mcpToken.replace(HASH_B, later)
      expect(await storage.mcpToken.get()).toEqual({ hash: HASH_B, createdAt: T0, rotatedAt: later })
    })

    it('refuses a value that is not a 64-character hash and keeps the stored one', async () => {
      await storage.mcpToken.replace(HASH_A, T0)
      await expect(storage.mcpToken.replace('short', T0)).rejects.toMatchObject({
        constraint: 'agent_value_invalid',
      })
      expect((await storage.mcpToken.get())?.hash).toBe(HASH_A)
    })
  })

  // --- Approvals (R7.3, R7.6, R23.3) -------------------------------------------

  describe('approvals', () => {
    it('creates a pending request numbered AP0001 with the binding and an audit entry', async () => {
      const created = await storage.approvals.create(approvalInput(HASH_A), approvalAuditEntry('created'))
      expect(created).toEqual({
        id: 'AP0001',
        kind: 'deployment',
        status: 'pending',
        binding: approvalInput().binding,
        bindingHash: HASH_A,
        clientIdentity: { name: 'claude', version: '1.0' },
        agentJobId: null,
        requestedAt: T0,
        expiresAt: '2025-01-02T00:00:00.000Z',
        decidedAt: null,
        approverChannel: null,
        failureReasons: [],
        invalidatedBy: null,
      })
      expect(await storage.approvals.get('AP0001')).toEqual(created)
      expect(await storage.approvals.get('AP9999')).toBeNull()

      // The audit entry is written with the change and names the new request.
      const { items } = await storage.agentAudit.list({ limit: 10 })
      expect(items).toHaveLength(1)
      expect(items[0]).toMatchObject({ kind: 'approval', approvalEvent: 'created', approvalId: 'AP0001' })
    })

    it('keeps a promotion binding with its project, promotion, and branch commit', async () => {
      const binding = {
        ...approvalInput().binding,
        promotion: { projectId: 'proj-1', promotionId: 'P0001', branchCommit: 'abc123' },
      }
      const created = await storage.approvals.create(approvalInput(HASH_A, { kind: 'promotion', binding }))
      expect((await storage.approvals.get(created.id))?.binding).toEqual(binding)
    })

    it('dedupe: a second pending request for one binding is refused, the first is found by binding, and no number is used', async () => {
      const first = await storage.approvals.create(approvalInput(HASH_A))

      const second = await outcome(() =>
        storage.approvals.create(approvalInput(HASH_A), approvalAuditEntry('created')),
      )
      expect(second).toEqual({
        ok: false,
        error: {
          name: 'StorageConstraintError',
          constraint: 'approval_pending_exists',
          message: 'Approval request AP0001 is already pending for this binding.',
        },
      })
      // The service reads the existing pending request back by its binding.
      expect(await storage.approvals.findPendingByBinding(HASH_A)).toEqual(first)
      expect(await storage.approvals.findPendingByBinding(HASH_B)).toBeNull()
      // Nothing of the refused create was kept: no row and no audit entry.
      expect(await storage.approvals.list()).toHaveLength(1)
      expect((await storage.agentAudit.list({ limit: 10 })).items).toEqual([])
      // The refused insert did not use up AP0002.
      expect((await storage.approvals.create(approvalInput(HASH_B))).id).toBe('AP0002')
    })

    it('transition is compare-and-set on the current status and appends its audit entry', async () => {
      await storage.approvals.create(approvalInput(HASH_A))

      // Wrong `from`: nothing changes and no audit entry is written.
      expect(
        await storage.approvals.transition('AP0001', ['approved'], 'consumed', {}, approvalAuditEntry('approved')),
      ).toBeNull()
      expect(await storage.approvals.transition('AP0404', ['pending'], 'approved')).toBeNull()
      expect((await storage.approvals.get('AP0001'))?.status).toBe('pending')

      const decidedAt = iso(CONTRACT_START_MS + 5_000)
      const approved = await storage.approvals.transition(
        'AP0001',
        ['pending'],
        'approved',
        { decidedAt, approverChannel: 'ui', approverClient: 'browser' },
        approvalAuditEntry('approved', { channel: 'ui' }),
      )
      expect(approved).toMatchObject({ status: 'approved', decidedAt, approverChannel: 'ui' })

      // `undefined` in a patch leaves a field as it is.
      const failed = await storage.approvals.transition('AP0001', ['approved'], 'failed_to_start', {
        decidedAt: undefined,
        failureReasons: ['deploy refused'],
      })
      expect(failed).toMatchObject({ status: 'failed_to_start', decidedAt, failureReasons: ['deploy refused'] })

      const { items } = await storage.agentAudit.list({ limit: 10 })
      expect(items.map((e) => [e.approvalEvent, e.approvalId])).toEqual([['approved', 'AP0001']])
    })

    it('transition with an expiresAfter guard applies only while expiresAt is later', async () => {
      await storage.approvals.create(approvalInput(HASH_A)) // expires 2025-01-02T00:00:00.000Z
      const guarded = (expiresAfter: string) =>
        storage.approvals.transition(
          'AP0001',
          ['pending'],
          'approved',
          { decidedAt: expiresAfter },
          approvalAuditEntry('approved', { channel: 'ui' }),
          { expiresAfter },
        )
      expect(await guarded('2025-01-02T00:00:00.000Z')).toBeNull()
      expect(await guarded('2025-01-02T00:00:00.001Z')).toBeNull()
      expect((await storage.approvals.get('AP0001'))?.status).toBe('pending')
      expect((await storage.agentAudit.list({ limit: 10 })).items).toEqual([])
      expect(await guarded('2025-01-01T23:59:59.999Z')).toMatchObject({ status: 'approved' })
    })

    it('a final request frees its binding, and moving another request back to pending is refused', async () => {
      await storage.approvals.create(approvalInput(HASH_A))
      await storage.approvals.transition('AP0001', ['pending'], 'rejected', { decidedAt: T0 })
      expect(await storage.approvals.findPendingByBinding(HASH_A)).toBeNull()
      expect((await storage.approvals.create(approvalInput(HASH_A))).id).toBe('AP0002')

      await expect(storage.approvals.transition('AP0001', ['rejected'], 'pending')).rejects.toMatchObject({
        constraint: 'approval_pending_exists',
      })
      expect((await storage.approvals.get('AP0001'))?.status).toBe('rejected')
    })

    it('lists newest first with filters and returns pending requests due for expiry', async () => {
      await storage.approvals.create(approvalInput(HASH_A, { expiresAt: '2025-01-02T00:00:00.000Z' }))
      await storage.approvals.create(
        approvalInput(HASH_B, {
          requestedAt: '2025-01-01T01:00:00.000Z',
          expiresAt: '2025-01-02T01:00:00.000Z',
          binding: { ...approvalInput().binding, deploymentId: 'dep-2' },
        }),
      )
      await storage.approvals.create(approvalInput(HASH_C, { requestedAt: '2025-01-01T02:00:00.000Z' }))
      await storage.approvals.transition('AP0003', ['pending'], 'canceled')

      expect((await storage.approvals.list()).map((a) => a.id)).toEqual(['AP0003', 'AP0002', 'AP0001'])
      expect((await storage.approvals.list({ status: ['pending'] })).map((a) => a.id)).toEqual([
        'AP0002',
        'AP0001',
      ])
      expect((await storage.approvals.list({ deploymentId: 'dep-2' })).map((a) => a.id)).toEqual(['AP0002'])
      expect((await storage.approvals.list({ limit: 1 })).map((a) => a.id)).toEqual(['AP0003'])

      // `expiresAt <= now` is due; the canceled one is not pending.
      expect((await storage.approvals.dueForExpiry('2025-01-02T00:00:00.000Z')).map((a) => a.id)).toEqual([
        'AP0001',
      ])
      expect((await storage.approvals.dueForExpiry('2025-01-03T00:00:00.000Z')).map((a) => a.id)).toEqual([
        'AP0001',
        'AP0002',
      ])
    })

    it('purgeTerminalOlderThan removes final requests strictly older than the cutoff, never pending or approved', async () => {
      const requestedAt = (n: number) => iso(CONTRACT_START_MS + n)
      await storage.approvals.create(approvalInput(HASH_A, { requestedAt: requestedAt(0) })) // AP0001 pending
      await storage.approvals.create(approvalInput(HASH_B, { requestedAt: requestedAt(0) })) // AP0002 approved
      await storage.approvals.transition('AP0002', ['pending'], 'approved')
      await storage.approvals.create(approvalInput(HASH_C, { requestedAt: requestedAt(0) })) // AP0003 rejected
      await storage.approvals.transition('AP0003', ['pending'], 'rejected')
      await storage.approvals.create(approvalInput('d'.repeat(64), { requestedAt: requestedAt(10) })) // AP0004 expired, at the cutoff
      await storage.approvals.transition('AP0004', ['pending'], 'expired')
      await storage.approvals.create(approvalInput('e'.repeat(64), { requestedAt: requestedAt(5) })) // AP0005 consumed
      await storage.approvals.transition('AP0005', ['pending'], 'approved')
      await storage.approvals.transition('AP0005', ['approved'], 'consumed')
      const feedBefore = await storage.changeFeed.currentSeq()

      expect(await storage.approvals.purgeTerminalOlderThan(requestedAt(0))).toBe(0)
      expect(await storage.approvals.purgeTerminalOlderThan(requestedAt(10))).toBe(2)
      expect((await storage.approvals.list()).map((a) => a.id).sort()).toEqual(['AP0001', 'AP0002', 'AP0004'])
      expect(await storage.approvals.purgeTerminalOlderThan(requestedAt(11))).toBe(1)
      expect((await storage.approvals.list()).map((a) => a.id).sort()).toEqual(['AP0001', 'AP0002'])
      // Deleting writes no change feed row, and the counter is not reused.
      expect(await storage.changeFeed.currentSeq()).toBe(feedBefore)
      expect((await storage.approvals.create(approvalInput(HASH_C))).id).toBe('AP0006')
    })
  })

  // --- Idempotency (R18) ------------------------------------------------------

  describe('idempotency', () => {
    it('begin gives new, then in_flight; complete gives replay; other arguments give conflict', async () => {
      expect(await storage.idempotency.begin('k1', 'deploy', HASH_A, T0)).toEqual({ state: 'new' })
      expect(await storage.idempotency.begin('k1', 'deploy', HASH_A, T0)).toEqual({ state: 'in_flight' })
      expect(await storage.idempotency.begin('k1', 'deploy', HASH_B, T0)).toEqual({ state: 'conflict' })
      expect(await storage.idempotency.begin('k1', 'cancel_deployment', HASH_A, T0)).toEqual({
        state: 'conflict',
      })

      const completedAt = iso(CONTRACT_START_MS + 1_000)
      await storage.idempotency.complete('k1', storedResult('deployed'), completedAt)
      expect(await storage.idempotency.begin('k1', 'deploy', HASH_A, completedAt)).toEqual({
        state: 'replay',
        result: storedResult('deployed'),
      })
      expect(await storage.idempotency.get('k1')).toEqual({
        key: 'k1',
        toolName: 'deploy',
        argsHash: HASH_A,
        state: 'done',
        result: storedResult('deployed'),
        createdAt: T0,
        completedAt,
      })
      // A second complete does not overwrite the stored result.
      await storage.idempotency.complete('k1', storedResult('other'), completedAt)
      expect((await storage.idempotency.get('k1'))?.result).toEqual(storedResult('deployed'))
    })

    it('release deletes only a running row, so a retry runs again', async () => {
      await storage.idempotency.begin('k1', 'deploy', HASH_A, T0)
      await storage.idempotency.release('k1')
      expect(await storage.idempotency.get('k1')).toBeNull()
      expect(await storage.idempotency.begin('k1', 'deploy', HASH_A, T0)).toEqual({ state: 'new' })

      await storage.idempotency.complete('k1', storedResult(), T0)
      await storage.idempotency.release('k1')
      expect((await storage.idempotency.get('k1'))?.state).toBe('done')
    })

    it('starts over after the 24 h retention and after a stale running row', async () => {
      await storage.idempotency.begin('done', 'deploy', HASH_A, T0)
      await storage.idempotency.complete('done', storedResult(), T0)
      await storage.idempotency.begin('stale', 'deploy', HASH_A, T0)

      const atTtl = iso(CONTRACT_START_MS + IDEMPOTENCY_TTL_MS)
      expect(await storage.idempotency.begin('done', 'deploy', HASH_B, atTtl)).toEqual({ state: 'conflict' })
      const pastTtl = iso(CONTRACT_START_MS + IDEMPOTENCY_TTL_MS + 1)
      expect(await storage.idempotency.begin('done', 'deploy', HASH_B, pastTtl)).toEqual({ state: 'new' })
      expect(await storage.idempotency.get('done')).toMatchObject({
        argsHash: HASH_B,
        state: 'running',
        result: null,
        createdAt: pastTtl,
        completedAt: null,
      })

      const atStale = iso(CONTRACT_START_MS + IDEMPOTENCY_STALE_RUNNING_MS)
      expect(await storage.idempotency.begin('stale', 'deploy', HASH_A, atStale)).toEqual({ state: 'in_flight' })
      const pastStale = iso(CONTRACT_START_MS + IDEMPOTENCY_STALE_RUNNING_MS + 1)
      expect(await storage.idempotency.begin('stale', 'deploy', HASH_A, pastStale)).toEqual({ state: 'new' })
    })

    it('refuses an empty or over-long key and purges rows created before the cutoff', async () => {
      await expect(storage.idempotency.begin('', 'deploy', HASH_A, T0)).rejects.toMatchObject({
        constraint: 'agent_value_invalid',
      })
      await expect(storage.idempotency.begin('k'.repeat(129), 'deploy', HASH_A, T0)).rejects.toMatchObject({
        constraint: 'agent_value_invalid',
      })
      await storage.idempotency.begin('k'.repeat(128), 'deploy', HASH_A, T0)
      await storage.idempotency.begin('late', 'deploy', HASH_A, iso(CONTRACT_START_MS + 10))

      expect(await storage.idempotency.purgeOlderThan(T0)).toBe(0)
      expect(await storage.idempotency.purgeOlderThan(iso(CONTRACT_START_MS + 10))).toBe(1)
      expect(await storage.idempotency.get('k'.repeat(128))).toBeNull()
      expect(await storage.idempotency.get('late')).not.toBeNull()
    })
  })

  // --- Agent_Activity_Log (R23.2, R23.6, R23.7) ---------------------------------

  describe('agentAudit', () => {
    it('appends with increasing ids and lists newest first with a keyset cursor', async () => {
      for (let i = 0; i < 5; i += 1) {
        const appended = await storage.agentAudit.append(
          auditEntry({ at: iso(CONTRACT_START_MS + i * 1000), summary: `call ${i}` }),
        )
        expect(appended.id).toBe(i + 1)
      }
      const first = await storage.agentAudit.list({ limit: 2 })
      expect(first.items.map((e) => e.id)).toEqual([5, 4])
      expect(first.nextCursor).toBe('4')
      const second = await storage.agentAudit.list({ limit: 2, cursor: first.nextCursor! })
      expect(second.items.map((e) => e.id)).toEqual([3, 2])
      const last = await storage.agentAudit.list({ limit: 2, cursor: second.nextCursor! })
      expect(last).toEqual({ items: [expect.objectContaining({ id: 1, summary: 'call 0' })], nextCursor: null })
    })

    it('filters by tool, outcome, time range, and related record id', async () => {
      await storage.agentAudit.append(auditEntry({ at: T0, toolName: 'deploy', outcome: 'error', deploymentId: 'd1' }))
      await storage.agentAudit.append(auditEntry({ at: iso(CONTRACT_START_MS + 1000), jobId: 'd1' }))
      await storage.agentAudit.append(auditEntry({ at: iso(CONTRACT_START_MS + 2000), outcome: 'denied' }))

      const ids = async (filter: Parameters<Storage['agentAudit']['list']>[0]) =>
        (await storage.agentAudit.list(filter)).items.map((e) => e.id)
      expect(await ids({ limit: 10, tool: 'deploy' })).toEqual([1])
      expect(await ids({ limit: 10, outcome: 'denied' })).toEqual([3])
      expect(await ids({ limit: 10, relatedId: 'd1' })).toEqual([2, 1])
      expect(await ids({ limit: 10, since: iso(CONTRACT_START_MS + 1000), until: iso(CONTRACT_START_MS + 1000) })).toEqual([2])
    })

    it('purges entries strictly older than the cutoff and never reuses an id', async () => {
      await storage.agentAudit.append(auditEntry({ at: T0 }))
      await storage.agentAudit.append(auditEntry({ at: iso(CONTRACT_START_MS + 1000) }))
      await storage.agentAudit.append(auditEntry({ at: iso(CONTRACT_START_MS + 2000) }))

      expect(await storage.agentAudit.purgeOlderThan(iso(CONTRACT_START_MS + 1000))).toBe(1)
      expect((await storage.agentAudit.list({ limit: 10 })).items.map((e) => e.id)).toEqual([3, 2])

      await storage.agentAudit.purgeOlderThan(iso(CONTRACT_START_MS + 5000))
      expect((await storage.agentAudit.append(auditEntry())).id).toBe(4)
    })

    it('refuses arguments that are not JSON or larger than 4096 bytes', async () => {
      await expect(storage.agentAudit.append(auditEntry({ argumentsJson: '{' }))).rejects.toMatchObject({
        constraint: 'agent_value_invalid',
      })
      const big = JSON.stringify({ text: 'x'.repeat(4096) })
      await expect(storage.agentAudit.append(auditEntry({ argumentsJson: big }))).rejects.toBeInstanceOf(
        StorageConstraintError,
      )
      expect((await storage.agentAudit.list({ limit: 10 })).items).toEqual([])
    })
  })

  // --- Agent_Jobs (R16.7) ------------------------------------------------------

  describe('agentJobs', () => {
    it('create sets updatedAt from createdAt and refuses a second job with the same id', async () => {
      const created = await storage.agentJobs.create(jobInput())
      expect(created).toEqual({ ...jobInput(), updatedAt: jobInput().createdAt })
      expect(await storage.agentJobs.get(created.id)).toEqual(created)
      await expect(storage.agentJobs.create(jobInput())).rejects.toMatchObject({ constraint: 'agent_job_exists' })
    })

    it('update applies the patch, leaves undefined fields, and stamps updatedAt from the storage clock', async () => {
      await storage.agentJobs.create(jobInput({ step: 'retrieving' }))
      clock.advance(7_000)
      const updated = await storage.agentJobs.update('job_aaaaaaaaaaaa', {
        phase: 'done',
        storedStatus: 'succeeded',
        progress: { done: 3, total: 3 },
        result: { files: 3 },
        step: undefined,
        finishedAt: clock.iso(),
      })
      expect(updated).toEqual({
        ...jobInput({ step: 'retrieving' }),
        phase: 'done',
        storedStatus: 'succeeded',
        progress: { done: 3, total: 3 },
        result: { files: 3 },
        finishedAt: clock.iso(),
        updatedAt: clock.iso(),
      })
      expect(await storage.agentJobs.update('job_missing00000', { phase: 'done' })).toBeNull()
      await expect(
        storage.agentJobs.update('job_aaaaaaaaaaaa', { result: { text: 'x'.repeat(16_384) } }),
      ).rejects.toMatchObject({ constraint: 'agent_value_invalid' })
      expect((await storage.agentJobs.get('job_aaaaaaaaaaaa'))?.result).toEqual({ files: 3 })
    })

    it('heartbeat only moves for the owner; lists active and per-deployment jobs in creation order; purges finished jobs', async () => {
      await storage.agentJobs.create(jobInput({ id: 'job_b', deploymentId: 'dep-1', createdAt: iso(CONTRACT_START_MS + 2) }))
      await storage.agentJobs.create(jobInput({ id: 'job_a', deploymentId: 'dep-1', createdAt: iso(CONTRACT_START_MS + 1) }))
      await storage.agentJobs.create(
        jobInput({ id: 'job_c', storedStatus: 'failed', phase: 'done', finishedAt: iso(CONTRACT_START_MS + 5) }),
      )

      await storage.agentJobs.heartbeat('job_a', 'someone-else', CONTRACT_START_MS + 99)
      expect((await storage.agentJobs.get('job_a'))?.heartbeatAt).toBe(CONTRACT_START_MS)
      await storage.agentJobs.heartbeat('job_a', 'owner-1', CONTRACT_START_MS + 99)
      expect((await storage.agentJobs.get('job_a'))?.heartbeatAt).toBe(CONTRACT_START_MS + 99)

      expect((await storage.agentJobs.listActive()).map((j) => j.id)).toEqual(['job_a', 'job_b'])
      expect((await storage.agentJobs.findByDeployment('dep-1')).map((j) => j.id)).toEqual(['job_a', 'job_b'])

      expect(await storage.agentJobs.purgeFinishedOlderThan(iso(CONTRACT_START_MS + 5))).toBe(0)
      expect(await storage.agentJobs.purgeFinishedOlderThan(iso(CONTRACT_START_MS + 6))).toBe(1)
      expect(await storage.agentJobs.get('job_c')).toBeNull()
      expect(await storage.agentJobs.get('job_a')).not.toBeNull()
    })
  })

  // --- Origins (R25.5) and sessions (R24.6) -------------------------------------

  describe('agentOrigins', () => {
    it('records the first Client_Identity per entity and project, and nothing without one', async () => {
      await storage.agentOrigins.record('deployment', '', 'd1', { name: 'claude', version: '1.0' }, 's1')
      await storage.agentOrigins.record('deployment', '', 'd1', { name: 'cursor', version: '2.0' }, 's2')
      await storage.agentOrigins.record('deployment', '', 'd2', null, 's1')
      await storage.agentOrigins.record('story', 'proj-1', 'US-0001', { name: 'cursor', version: '2.0' }, null)

      const deployments = await storage.agentOrigins.get('deployment', '', ['d1', 'd2', 'd3'])
      expect([...deployments.entries()]).toEqual([['d1', { name: 'claude', version: '1.0' }]])
      expect((await storage.agentOrigins.get('story', 'proj-1', ['US-0001'])).get('US-0001')).toEqual({
        name: 'cursor',
        version: '2.0',
      })
      expect((await storage.agentOrigins.get('story', 'proj-2', ['US-0001'])).size).toBe(0)
    })

    it('purgeOrphansOlderThan removes only rows whose entity is gone and that are strictly older than the cutoff', async () => {
      const env = (label: string, orgType: 'sandbox' | 'production') =>
        storage.environments.create({
          label,
          username: `${label.toLowerCase()}@example.com`,
          mode: 'cli',
          alias: label.toLowerCase(),
          orgType,
          instanceUrl: `https://${label.toLowerCase()}.my.salesforce.com`,
        })
      const dev = await env('Dev', 'sandbox')
      const qa = await env('QA', 'production')
      const deployment = await storage.deployments.create({
        mode: 'cli',
        name: 'Release 1',
        sourceEnvId: dev.id,
        targetEnvId: qa.id,
        sourceUsername: dev.username,
        targetUsername: qa.username,
        sourceLabel: dev.label,
        targetLabel: qa.label,
        targetOrgType: qa.orgType,
        selectionHash: 'hash-empty',
      })
      const project = await storage.projects.create({
        mode: 'cli',
        label: 'Alpha',
        root: '/work/alpha',
        defaultPackageDir: 'force-app',
      })
      const story = await storage.userStories.create({ projectId: project.id, title: 'A', startStageId: 's1' })

      const client = { name: 'claude', version: '1.0' }
      await storage.agentOrigins.record('deployment', '', deployment.id, client, null) // live
      await storage.agentOrigins.record('deployment', '', 'gone-dep', client, null) // orphan
      await storage.agentOrigins.record('story', project.id, story.id, client, null) // live
      await storage.agentOrigins.record('story', 'other-project', story.id, client, null) // orphan
      await storage.agentOrigins.record('promotion', project.id, 'P0001', client, null) // orphan
      clock.advance(1_000)
      await storage.agentOrigins.record('deployment', '', 'gone-later', client, null) // orphan, at the cutoff

      const cutoff = clock.iso()
      expect(await storage.agentOrigins.purgeOrphansOlderThan(iso(CONTRACT_START_MS))).toBe(0)
      expect(await storage.agentOrigins.purgeOrphansOlderThan(cutoff)).toBe(3)
      const deployments = await storage.agentOrigins.get('deployment', '', [deployment.id, 'gone-dep', 'gone-later'])
      expect([...deployments.keys()].sort()).toEqual([deployment.id, 'gone-later'].sort())
      expect((await storage.agentOrigins.get('story', project.id, [story.id])).size).toBe(1)
      expect((await storage.agentOrigins.get('story', 'other-project', [story.id])).size).toBe(0)
      expect((await storage.agentOrigins.get('promotion', project.id, ['P0001'])).size).toBe(0)

      // Removing the project makes its story's origin an orphan.
      await storage.projects.remove(project.id)
      expect(await storage.agentOrigins.purgeOrphansOlderThan(iso(clock.ms() + 1))).toBe(2)
      expect((await storage.agentOrigins.get('story', project.id, [story.id])).size).toBe(0)
      expect((await storage.agentOrigins.get('deployment', '', [deployment.id])).size).toBe(1)
    })
  })

  describe('agentSessions', () => {
    it('upserts, heartbeats, lists live sessions by start time, purges stale ones, and removes', async () => {
      await storage.agentSessions.upsert(sessionRow({ sessionId: 's2', startedAt: iso(CONTRACT_START_MS + 1) }))
      await storage.agentSessions.upsert(sessionRow({ sessionId: 's1' }))
      await storage.agentSessions.upsert(sessionRow({ sessionId: 's1', clientName: 'cursor' }))
      await storage.agentSessions.heartbeat('s2', CONTRACT_START_MS + 20_000)
      await storage.agentSessions.heartbeat('missing', CONTRACT_START_MS + 20_000)

      const now = CONTRACT_START_MS + 30_000
      // A session exactly maxAge old is still live.
      expect((await storage.agentSessions.listLive(now, 30_000)).map((s) => [s.sessionId, s.clientName])).toEqual([
        ['s1', 'cursor'],
        ['s2', 'claude'],
      ])
      expect((await storage.agentSessions.listLive(now + 1, 30_000)).map((s) => s.sessionId)).toEqual(['s2'])

      expect(await storage.agentSessions.purgeStale(now + 1, 30_000)).toBe(1)
      await storage.agentSessions.remove('s2')
      expect(await storage.agentSessions.listLive(now, 30_000)).toEqual([])
    })
  })

  // --- Change feed (R22.4, R4.13) -----------------------------------------------

  describe('changeFeed', () => {
    it('keeps one row per entity with its latest sequence number, ascending', async () => {
      expect(await storage.changeFeed.currentSeq()).toBe(0)
      await storage.approvals.create(approvalInput(HASH_A)) // seq 1
      await storage.agentJobs.create(jobInput({ id: 'job_a' })) // seq 2
      await storage.agentJobs.create(jobInput({ id: 'job_b' })) // seq 3
      await storage.agentJobs.update('job_a', { step: 'listing' }) // seq 4
      await storage.agentJobs.heartbeat('job_b', 'not-the-owner', CONTRACT_START_MS + 1) // no write

      expect(await storage.changeFeed.since(0)).toEqual([
        { entity: 'approval', entityId: 'AP0001', seq: 1 },
        { entity: 'job', entityId: 'job_b', seq: 3 },
        { entity: 'job', entityId: 'job_a', seq: 4 },
      ])
      expect(await storage.changeFeed.currentSeq()).toBe(4)
      expect(await storage.changeFeed.since(3)).toEqual([{ entity: 'job', entityId: 'job_a', seq: 4 }])

      await storage.approvals.transition('AP0001', ['pending'], 'rejected') // seq 5
      expect((await storage.changeFeed.since(4)).map((r) => [r.entityId, r.seq])).toEqual([['AP0001', 5]])
    })

    it('purges rows below the cutoff and keeps counting from the remaining maximum', async () => {
      await storage.agentJobs.create(jobInput({ id: 'job_a' })) // seq 1
      await storage.agentJobs.create(jobInput({ id: 'job_b' })) // seq 2
      await storage.agentJobs.create(jobInput({ id: 'job_c' })) // seq 3

      expect(await storage.changeFeed.purgeOlderThan(3)).toBe(2)
      expect(await storage.changeFeed.since(0)).toEqual([{ entity: 'job', entityId: 'job_c', seq: 3 }])
      await storage.agentJobs.update('job_a', { step: 'again' })
      expect(await storage.changeFeed.currentSeq()).toBe(4)
    })
  })

  // --- Monitor_Lease (R4.3 to R4.7) ----------------------------------------------

  describe('monitorLease', () => {
    const lease = (ownerId: string, now: number) => ({
      ownerId,
      ownerKind: 'web' as const,
      pid: 100,
      now,
      ttlMs: 30_000,
    })

    it('is taken when absent, refused to another owner while live, and free once expired', async () => {
      expect(await storage.monitorLease.get()).toBeNull()
      expect(await storage.monitorLease.acquireOrRenew(lease('a', CONTRACT_START_MS))).toBe(true)
      expect(await storage.monitorLease.acquireOrRenew(lease('b', CONTRACT_START_MS + 29_999))).toBe(false)

      // Renewal by the owner keeps acquiredAt.
      expect(await storage.monitorLease.acquireOrRenew(lease('a', CONTRACT_START_MS + 10_000))).toBe(true)
      expect(await storage.monitorLease.get()).toEqual({
        ownerId: 'a',
        ownerKind: 'web',
        pid: 100,
        acquiredAt: CONTRACT_START_MS,
        renewedAt: CONTRACT_START_MS + 10_000,
        expiresAt: CONTRACT_START_MS + 40_000,
      })

      // At expiresAt the row counts as free.
      expect(
        await storage.monitorLease.acquireOrRenew({ ...lease('b', CONTRACT_START_MS + 40_000), ownerKind: 'mcp-stdio', pid: 7 }),
      ).toBe(true)
      expect(await storage.monitorLease.get()).toMatchObject({
        ownerId: 'b',
        ownerKind: 'mcp-stdio',
        pid: 7,
        acquiredAt: CONTRACT_START_MS + 40_000,
      })
    })

    it('release frees the lease only for its owner', async () => {
      await storage.monitorLease.acquireOrRenew(lease('a', CONTRACT_START_MS))
      await storage.monitorLease.release('b')
      expect((await storage.monitorLease.get())?.ownerId).toBe('a')
      await storage.monitorLease.release('a')
      expect(await storage.monitorLease.get()).toBeNull()
      expect(await storage.monitorLease.acquireOrRenew(lease('b', CONTRACT_START_MS + 1))).toBe(true)
    })
  })

  // --- Project_Lock (R4.9 to R4.11) ----------------------------------------------

  describe('projectLocks', () => {
    const take = (holderId: string, now: number, projectId = 'p1', operation = 'git.commit') =>
      storage.projectLocks.acquire({ projectId, holderId, operation, now, ttlMs: 60_000 })

    it('has one holder per project and reports the holding operation and its start', async () => {
      expect(await take('h1', CONTRACT_START_MS)).toEqual({ ok: true })
      expect(await take('h2', CONTRACT_START_MS + 1, 'p1', 'retrieve')).toEqual({
        ok: false,
        heldBy: { operation: 'git.commit', since: T0 },
      })
      expect(await take('h2', CONTRACT_START_MS + 1, 'p2', 'retrieve')).toEqual({ ok: true })
      expect(await storage.projectLocks.holder('p1', CONTRACT_START_MS + 1)).toEqual({
        operation: 'git.commit',
        since: T0,
      })
    })

    it('renews only for its holder, counts an expired row as free, and releases only its holder', async () => {
      await take('h1', CONTRACT_START_MS)
      expect(await storage.projectLocks.renew('p1', 'h2', CONTRACT_START_MS + 30_000, 60_000)).toBe(false)
      expect(await storage.projectLocks.renew('p1', 'h1', CONTRACT_START_MS + 30_000, 60_000)).toBe(true)
      expect(await storage.projectLocks.renew('p9', 'h1', CONTRACT_START_MS + 30_000, 60_000)).toBe(false)

      // Renewed to 90 s: still held at 89.999 s, free at 90 s.
      expect(await storage.projectLocks.holder('p1', CONTRACT_START_MS + 89_999)).not.toBeNull()
      expect(await storage.projectLocks.holder('p1', CONTRACT_START_MS + 90_000)).toBeNull()
      expect(await take('h2', CONTRACT_START_MS + 89_999)).toMatchObject({ ok: false })
      expect(await take('h2', CONTRACT_START_MS + 90_000, 'p1', 'merge')).toEqual({ ok: true })

      // The old holder's release does not free the new holder's row.
      await storage.projectLocks.release('p1', 'h1')
      expect(await storage.projectLocks.holder('p1', CONTRACT_START_MS + 90_001)).toEqual({
        operation: 'merge',
        since: iso(CONTRACT_START_MS + 90_000),
      })
      await storage.projectLocks.release('p1', 'h2')
      expect(await storage.projectLocks.holder('p1', CONTRACT_START_MS + 90_001)).toBeNull()
    })
  })

  // --- Sample job cancellations (R4.12) -------------------------------------------

  describe('sampleJobs', () => {
    it('keeps the first cancellation time per job', async () => {
      expect(await storage.sampleJobs.getCanceledAt('sample-deploy-1')).toBeNull()
      await storage.sampleJobs.setCanceled('sample-deploy-1', CONTRACT_START_MS + 5)
      await storage.sampleJobs.setCanceled('sample-deploy-1', CONTRACT_START_MS + 1)
      await storage.sampleJobs.setCanceled('sample-deploy-2', CONTRACT_START_MS + 9)
      expect(await storage.sampleJobs.getCanceledAt('sample-deploy-1')).toBe(CONTRACT_START_MS + 5)
      expect(await storage.sampleJobs.getCanceledAt('sample-deploy-2')).toBe(CONTRACT_START_MS + 9)
    })
  })
})

// --- Same sequence on both backends -------------------------------------------------

describe('agent namespaces give the same outcomes and state on both backends', () => {
  it('a mixed sequence of every namespace, with refused calls and clock moves', async () => {
    const steps: AgentStep[] = [
      (s) => s.agentSettings.set({ enabled: true, auditRetentionDays: 30 }),
      (s) => s.agentSettings.set({ auditRetentionDays: 0 }),
      (s) => s.accessLevels.fillMissing('environment', ['e1', 'e2']),
      (s) => s.accessLevels.set('environment', 'e1', 'read-only'),
      (s, c) => s.mcpToken.replace(HASH_A, c.iso()),
      (s) => s.approvals.create(approvalInput(HASH_A), approvalAuditEntry('created')),
      (s) => s.approvals.create(approvalInput(HASH_A), approvalAuditEntry('created')),
      (s) => s.approvals.findPendingByBinding(HASH_A),
      (s, c) => s.idempotency.begin('k1', 'deploy', HASH_B, c.iso()),
      (s, c) => s.idempotency.begin('k1', 'deploy', HASH_B, c.iso()),
      (s, c) => s.agentJobs.create(jobInput({ id: 'job_a', createdAt: c.iso(), approvalId: 'AP0001' })),
      async (s, c) => {
        c.advance(2_000)
        return s.approvals.transition(
          'AP0001',
          ['pending'],
          'approved',
          { decidedAt: c.iso(), approverChannel: 'ui', approverClient: 'browser' },
          approvalAuditEntry('approved', { at: c.iso(), channel: 'ui' }),
        )
      },
      (s, c) => s.idempotency.complete('k1', storedResult('awaiting'), c.iso()),
      (s, c) => s.idempotency.begin('k1', 'deploy', HASH_B, c.iso()),
      (s) => s.agentJobs.update('job_a', { phase: 'tracking', step: 'deploying' }),
      (s, c) => s.agentAudit.append(auditEntry({ at: c.iso(), toolName: 'deploy', jobId: 'job_a' })),
      (s) => s.agentOrigins.record('deployment', '', 'dep-1', { name: 'claude', version: '1.0' }, 's1'),
      (s, c) => s.agentSessions.upsert(sessionRow({ heartbeatAt: c.ms() })),
      (s, c) => s.monitorLease.acquireOrRenew({ ownerId: 'a', ownerKind: 'web', pid: 1, now: c.ms(), ttlMs: 30_000 }),
      (s, c) => s.monitorLease.acquireOrRenew({ ownerId: 'b', ownerKind: 'mcp-stdio', pid: 2, now: c.ms(), ttlMs: 30_000 }),
      (s, c) => s.projectLocks.acquire({ projectId: 'p1', holderId: 'h1', operation: 'retrieve', now: c.ms(), ttlMs: 60_000 }),
      (s, c) => s.projectLocks.acquire({ projectId: 'p1', holderId: 'h2', operation: 'merge', now: c.ms(), ttlMs: 60_000 }),
      (s, c) => s.sampleJobs.setCanceled('sample-1', c.ms()),
      async (s, c) => {
        c.advance(60_000)
        return s.agentAudit.purgeOlderThan(new Date(CONTRACT_START_MS + 1).toISOString())
      },
      (s) => s.agentAudit.list({ limit: 1 }),
    ]
    const runs = await runAgentSequence(steps, {
      idempotencyKeys: ['k1'],
      jobIds: ['job_a'],
      projectIds: ['p1'],
      sampleJobIds: ['sample-1'],
      origins: [{ entity: 'deployment', projectId: '', ids: ['dep-1', 'dep-2'] }],
    })

    expect(runs.SqliteStorage.outcomes).toEqual(runs.MemoryStorage.outcomes)
    expect(runs.SqliteStorage.state).toEqual(runs.MemoryStorage.state)

    // Spot checks that the sequence did what it says, so equal is not trivially empty.
    const out = runs.MemoryStorage.outcomes
    expect(out[1]).toMatchObject({ ok: false, error: { constraint: 'audit_retention_range' } })
    expect(out[6]).toMatchObject({ ok: false, error: { constraint: 'approval_pending_exists' } })
    expect(out[9]).toEqual({ ok: true, value: { state: 'in_flight' } })
    expect(out[13]).toEqual({ ok: true, value: { state: 'replay', result: storedResult('awaiting') } })
    expect(out[19]).toEqual({ ok: true, value: false })
    expect(out[21]).toMatchObject({ ok: true, value: { ok: false, heldBy: { operation: 'retrieve' } } })
    expect(out[23]).toEqual({ ok: true, value: 1 })
    const state = runs.MemoryStorage.state
    expect(state.jobs[0]).toMatchObject({ phase: 'tracking', updatedAt: iso(CONTRACT_START_MS + 2_000) })
    expect(state.feed.map((r) => r.entity)).toEqual(['approval', 'job'])
    expect(state.locks).toEqual([null])
  })
})
