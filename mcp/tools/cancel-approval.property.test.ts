// Property 49: `cancel_approval_request` succeeds exactly for a pending request
// from the same client.
//
// **Validates: Requirements 15.2**
//
// For any stored Approval_Request status, any requester Client_Identity (or
// none), any calling session identity (or none), and a clock around the 24 h
// expiry, the cancel succeeds if and only if the request is still pending after
// the lazy re-check and both identities are present and equal. On success the
// row is `canceled` with exactly one new `canceled` audit entry on channel
// `agent`; on refusal nothing about the request changes (beyond the lazy
// expiry the read itself records) and no `canceled` entry is written.
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { MemoryStorage } from '@/lib/storage/memory'
import { addresses } from '../addresses'
import { bindingHash } from '../approvals/binding'
import { createApprovalService, type ApprovalStatus } from '../approvals/service'
import { dispatch, type DispatchDeps, type DispatchExtra, type ToolCallResult } from '../pipeline'
import { createSessionLimiter } from '../rate-limit'
import type { McpServices } from '../services'
import type { ClientIdentity, ElicitationPort } from '../tool'
import { createApprovalTools } from './approvals'

const DAY_MS = 24 * 60 * 60 * 1000
const REQUESTED_AT_MS = Date.parse('2030-01-01T00:00:00.000Z')
const noElicit: ElicitationPort = { supported: false, request: () => Promise.reject(new Error('no elicitation')) }
const cancelTool = createApprovalTools({ mode: () => 'sample', available: () => true }).find((t) => t.name === 'cancel_approval_request')!

type CancelOut = { approval: { id: string; status: string }; canceled: boolean; refusal: 'not_pending' | 'other_client' | null }

const STATUSES: readonly ApprovalStatus[] = ['pending', 'approved', 'consumed', 'rejected', 'expired', 'invalidated', 'canceled', 'failed_to_start']

// Small pools so equal and different names and versions both come up often.
const identityArb: fc.Arbitrary<ClientIdentity | null> = fc.option(
  fc.record({ name: fc.constantFrom('claude-code', 'cursor'), version: fc.constantFrom('1.0.0', '1.0.1') }),
  { nil: null, freq: 4 },
)

// Clock offsets from requestedAt: well before, just before, at, and after the 24 h expiry.
const offsetArb = fc.oneof(
  fc.integer({ min: 0, max: DAY_MS - 1 }),
  fc.integer({ min: DAY_MS - 5, max: DAY_MS + 5 }),
  fc.integer({ min: DAY_MS, max: 2 * DAY_MS }),
)

/** Moves a fresh pending request to `status` along legal edges, writing no audit entry. */
async function moveTo(storage: MemoryStorage, id: string, status: ApprovalStatus): Promise<void> {
  const at = new Date(REQUESTED_AT_MS + 1).toISOString()
  switch (status) {
    case 'pending':
      return
    case 'approved':
      await storage.approvals.transition(id, ['pending'], 'approved', { decidedAt: at, approverChannel: 'ui' })
      return
    case 'consumed':
    case 'failed_to_start':
      await storage.approvals.transition(id, ['pending'], 'approved', { decidedAt: at, approverChannel: 'ui' })
      await storage.approvals.transition(id, ['approved'], status, status === 'failed_to_start' ? { failureReasons: ['gate'] } : {})
      return
    case 'rejected':
      await storage.approvals.transition(id, ['pending'], 'rejected', { decidedAt: at, approverChannel: 'ui' })
      return
    case 'invalidated':
      await storage.approvals.transition(id, ['pending'], 'invalidated', { invalidatedBy: 'selection' })
      return
    case 'expired':
    case 'canceled':
      await storage.approvals.transition(id, ['pending'], status, status === 'canceled' ? { decidedAt: at } : {})
      return
  }
}

async function scenario(status: ApprovalStatus, requester: ClientIdentity | null, caller: ClientIdentity | null, offsetMs: number) {
  const storage = new MemoryStorage()
  await storage.agentSettings.set({ enabled: true })
  const dev = await storage.environments.create({ username: 'dev@x', alias: null, label: 'Dev', orgType: 'sandbox', instanceUrl: null, mode: 'sample' })
  const prod = await storage.environments.create({ username: 'prod@x', alias: null, label: 'Prod', orgType: 'production', instanceUrl: null, mode: 'sample' })
  await storage.accessLevels.set('environment', dev.id, 'full-with-approval')
  await storage.accessLevels.set('environment', prod.id, 'full-with-approval')
  const d = await storage.deployments.create({
    mode: 'sample', name: 'To Prod', sourceEnvId: dev.id, targetEnvId: prod.id, sourceUsername: 'dev@x', targetUsername: 'prod@x',
    sourceLabel: 'Dev', targetLabel: 'Prod', targetOrgType: 'production', selectionHash: 'h',
  })
  await storage.deployments.queue(d.id)
  const binding = { deploymentId: d.id, selectionHash: 'a'.repeat(64), validationId: '0Af000000000001', targetEnvironmentId: prod.id, targetLabel: 'Prod', testLevel: 'RunLocalTests' as const }
  const created = await storage.approvals.create({
    kind: 'deployment',
    binding,
    bindingHash: bindingHash(binding),
    clientIdentity: requester,
    agentJobId: null,
    requestedAt: new Date(REQUESTED_AT_MS).toISOString(),
    expiresAt: new Date(REQUESTED_AT_MS + DAY_MS).toISOString(),
  })
  await moveTo(storage, created.id, status)

  const nowMs = REQUESTED_AT_MS + offsetMs
  const approvals = createApprovalService({
    storage: () => storage,
    now: () => nowMs,
    // The live binding equals the stored one: only the expiry can move a pending request.
    capture: {
      captureBinding: async () => ({ ok: true, binding }),
    } as unknown as Parameters<typeof createApprovalService>[0]['capture'],
  })
  const deps: DispatchDeps = {
    storage: () => storage,
    mode: () => 'sample',
    now: () => nowMs,
    services: () => ({ storage, approvals }) as unknown as McpServices,
    serviceAvailable: () => true,
    settingsAddress: () => addresses().agentAccessSettings(),
    outputCheck: 'throw',
    stderr: () => undefined,
  }
  const extra: DispatchExtra = {
    session: { id: 'session-1', transport: 'stdio', client: caller, capabilities: undefined, limiter: createSessionLimiter({ now: () => nowMs }), elicit: noElicit },
  }
  const before = (await storage.approvals.get(created.id))!
  const auditBefore = (await storage.agentAudit.list({ kind: 'approval', limit: 100 })).items.length
  const result: ToolCallResult = await dispatch(cancelTool, { approvalId: created.id }, extra, deps)
  const after = (await storage.approvals.get(created.id))!
  const auditAfter = (await storage.agentAudit.list({ kind: 'approval', limit: 100 })).items
  return { before, after, result, auditAfter, auditBefore, nowMs }
}

function sameIdentity(a: ClientIdentity | null, b: ClientIdentity | null): boolean {
  return a !== null && b !== null && a.name === b.name && a.version === b.version
}

describe('Property 49: cancel_approval_request succeeds exactly for a pending request from the same client', () => {
  it('cancels iff still pending and the identities match; otherwise changes nothing', async () => {
    await fc.assert(
      fc.asyncProperty(fc.constantFrom(...STATUSES), identityArb, identityArb, offsetArb, async (status, requester, caller, offsetMs) => {
        const { before, after, result, auditAfter, auditBefore, nowMs } = await scenario(status, requester, caller, offsetMs)
        expect(result.isError, JSON.stringify(result.structuredContent)).toBeUndefined()
        const out = result.structuredContent as CancelOut

        const lazilyExpired = status === 'pending' && nowMs >= Date.parse(before.expiresAt)
        const stillPending = status === 'pending' && !lazilyExpired
        const expected = stillPending && sameIdentity(requester, caller)
        const added = auditAfter.length - auditBefore
        const canceledEntries = auditAfter.filter((e) => e.approvalEvent === 'canceled' && e.approvalId === before.id)

        expect(out.canceled).toBe(expected)
        if (expected) {
          expect(out.refusal).toBeNull()
          expect(out.approval.status).toBe('canceled')
          expect(after).toEqual({ ...before, status: 'canceled', decidedAt: new Date(nowMs).toISOString() })
          expect(added).toBe(1)
          expect(canceledEntries).toHaveLength(1)
          expect(canceledEntries[0]).toMatchObject({ kind: 'approval', channel: 'agent', outcome: 'ok' })
          return
        }

        expect(out.refusal).toBe(stillPending ? 'other_client' : 'not_pending')
        expect(canceledEntries).toHaveLength(0)
        if (lazilyExpired) {
          // The read itself records the expiry (channel system); nothing else changes.
          expect(after).toEqual({ ...before, status: 'expired' })
          expect(out.approval.status).toBe('expired')
          expect(added).toBe(1)
          expect(auditAfter.some((e) => e.approvalEvent === 'expired' && e.channel === 'system')).toBe(true)
        } else {
          expect(after).toEqual(before)
          expect(out.approval.status).toBe(status)
          expect(added).toBe(0)
        }
      }),
      { numRuns: 150 },
    )
  })
})
