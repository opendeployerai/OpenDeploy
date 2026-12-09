import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { CurrentHashResult } from '../../lib/deployments/service'
import type { Promotion } from '../../lib/pipeline/types'
import { MemoryStorage } from '../../lib/storage/memory'
import type { Deployment, Storage, TestLevel } from '../../lib/storage/types'
import { bindingHash, canonicalBindingJson, createBindingCapture, type ApprovalBinding } from './binding'
import { APPROVAL_TTL_MS, createApprovalService } from './service'

// Feature: mcp-server, Property 17: An Approval_Binding equals the live values at
// capture time, and its expiry is exactly 24 hours after the request time.
// **Validates: Requirements 7.3**
//
// The capture half: every field of a captured binding equals the live value it
// was read from, and the binding hash identifies the binding. The expiry half:
// a request made through the ApprovalService stores that binding, is requested
// at the clock time, and expires exactly 24 hours later.

const hex = (length: number) => fc.stringMatching(new RegExp(`^[0-9a-f]{${length}}$`))
const id = fc.stringMatching(/^[A-Za-z0-9]{1,18}$/)
const label = fc.string({ minLength: 1, maxLength: 30 })
const testLevel = fc.constantFrom<TestLevel>('NoTestRun', 'RunLocalTests', 'RunAllTestsInOrg')

/** The live state of one validated deployment (and optionally its promotion) at capture time. */
const liveState = fc.record({
  deploymentId: id,
  selectionHash: hex(64),
  validationId: fc.stringMatching(/^0Af[0-9A-Za-z]{12}$/),
  targetEnvironmentId: id,
  targetLabel: label,
  testLevel,
  promotion: fc.option(
    fc.record({ projectId: id, promotionId: id, branch: fc.stringMatching(/^promotion\/[a-z0-9-]{1,20}$/), head: hex(40) }),
    { nil: undefined },
  ),
})
type LiveState = typeof liveState extends fc.Arbitrary<infer T> ? T : never

function deploymentOf(live: LiveState): Deployment {
  return {
    id: live.deploymentId,
    targetEnvId: live.targetEnvironmentId,
    targetLabel: live.targetLabel,
    // The stored hash is the creation-time hash; the live hash comes from currentSelectionHash.
    selectionHash: 'f'.repeat(64),
    validation: {
      status: 'succeeded',
      jobId: live.validationId,
      testLevel: live.testLevel,
      selectionHash: live.selectionHash,
      quickDeployEligible: true,
      errors: [],
      testFailures: [],
      finishedAt: '2026-05-04T12:00:00.000Z',
    },
  } as unknown as Deployment
}

function promotionOf(live: LiveState): Promotion | null {
  if (!live.promotion) return null
  return {
    id: live.promotion.promotionId,
    projectId: live.promotion.projectId,
    sourceStageId: 's1',
    destStageId: 's2',
    storyIds: ['US-0001'],
    branch: live.promotion.branch,
    state: 'awaiting_confirmation',
    isBackPromotion: false,
    deploymentId: live.deploymentId,
    createdAt: '2026-05-04T12:00:00.000Z',
  }
}

/** A capture reading exactly the given live state. */
function captureOver(live: LiveState) {
  const deployment = deploymentOf(live)
  const promotion = promotionOf(live)
  return createBindingCapture({
    getDeployment: async (requested) => (requested === deployment.id ? deployment : null),
    currentSelectionHash: async (requested): Promise<CurrentHashResult> =>
      requested === deployment.id
        ? { ok: true, hash: live.selectionHash }
        : { ok: false, reason: 'not_found', message: 'not found' },
    getPromotion: async (projectId, promotionId) =>
      promotion && promotion.projectId === projectId && promotion.id === promotionId ? promotion : null,
    readPromotionHead: async (record) => (live.promotion && record.branch === live.promotion.branch ? live.promotion.head : null),
  })
}

function expectedBinding(live: LiveState): ApprovalBinding {
  return {
    deploymentId: live.deploymentId,
    selectionHash: live.selectionHash,
    validationId: live.validationId,
    targetEnvironmentId: live.targetEnvironmentId,
    targetLabel: live.targetLabel,
    testLevel: live.testLevel,
    ...(live.promotion
      ? { promotion: { projectId: live.promotion.projectId, promotionId: live.promotion.promotionId, branchCommit: live.promotion.head } }
      : {}),
  }
}

const bindingArb: fc.Arbitrary<ApprovalBinding> = liveState.map(expectedBinding)

/** One changed field of a binding, always to a different value. */
const mutation = fc.constantFrom(
  'deploymentId',
  'selectionHash',
  'validationId',
  'targetEnvironmentId',
  'targetLabel',
  'testLevel',
  'promotion',
  'promotion.projectId',
  'promotion.promotionId',
  'promotion.branchCommit',
)

function mutate(binding: ApprovalBinding, field: string): ApprovalBinding {
  const other = (value: string) => `${value}x`
  switch (field) {
    case 'testLevel':
      return { ...binding, testLevel: binding.testLevel === 'RunLocalTests' ? 'RunAllTestsInOrg' : 'RunLocalTests' }
    case 'promotion':
      return binding.promotion
        ? { ...binding, promotion: undefined }
        : { ...binding, promotion: { projectId: 'p', promotionId: 'P0001', branchCommit: '1'.repeat(40) } }
    case 'promotion.projectId':
    case 'promotion.promotionId':
    case 'promotion.branchCommit': {
      const promotion = binding.promotion ?? { projectId: 'p', promotionId: 'P0001', branchCommit: '1'.repeat(40) }
      const key = field.split('.')[1] as keyof typeof promotion
      return { ...binding, promotion: { ...promotion, [key]: other(promotion[key]) } }
    }
    default: {
      const key = field as 'deploymentId' | 'selectionHash' | 'validationId' | 'targetEnvironmentId' | 'targetLabel'
      return { ...binding, [key]: other(binding[key]) }
    }
  }
}

describe('Property 17: binding capture', () => {
  it('captures a binding whose every field equals the live value', async () => {
    await fc.assert(
      fc.asyncProperty(liveState, async (live) => {
        const capture = captureOver(live)
        const ref = live.promotion ? { projectId: live.promotion.projectId, promotionId: live.promotion.promotionId } : undefined
        const result = await capture.captureBinding(live.deploymentId, ref)
        expect(result).toEqual({ ok: true, binding: expectedBinding(live) })
        if (result.ok) expect(bindingHash(result.binding)).toBe(bindingHash(expectedBinding(live)))
      }),
      { numRuns: 200 },
    )
  })

  it('gives equal bindings equal hashes, whatever the key order', () => {
    fc.assert(
      fc.property(bindingArb, (binding) => {
        const reversed = Object.fromEntries(Object.entries(binding).reverse()) as ApprovalBinding
        if (binding.promotion) {
          reversed.promotion = Object.fromEntries(Object.entries(binding.promotion).reverse()) as ApprovalBinding['promotion']
        }
        expect(canonicalBindingJson(reversed)).toBe(canonicalBindingJson(binding))
        expect(bindingHash(reversed)).toBe(bindingHash(binding))
        expect(bindingHash(binding)).toMatch(/^[0-9a-f]{64}$/)
      }),
      { numRuns: 200 },
    )
  })

  it('gives a different hash when any bound field changes', () => {
    fc.assert(
      fc.property(bindingArb, mutation, (binding, field) => {
        expect(bindingHash(mutate(binding, field))).not.toBe(bindingHash(binding))
      }),
      { numRuns: 300 },
    )
  })
})

// --- Expiry half: requests made through the ApprovalService -------------------

/** Request instants between 2000 and 2100, so every ISO-8601 string is a plain `YYYY-...Z`. */
const clockMs = fc.integer({ min: Date.UTC(2000, 0, 1), max: Date.UTC(2100, 0, 1) })

const requestInputs = fc.record({
  nowMs: clockMs,
  selectionHash: hex(64),
  validationId: fc.stringMatching(/^0Af[0-9A-Za-z]{12}$/),
  // "Prod ..." never collides with the source label "Dev", ignoring case.
  targetLabel: fc.stringMatching(/^[A-Za-z0-9 ]{0,20}$/).map((suffix) => `Prod ${suffix}`),
  testLevel,
  client: fc.option(fc.record({ name: fc.stringMatching(/^[a-z-]{1,20}$/), version: fc.stringMatching(/^\d{1,2}\.\d{1,2}\.\d{1,2}$/) }), {
    nil: null,
  }),
  agentJobId: fc.option(fc.stringMatching(/^job_[a-z0-9]{12}$/), { nil: null }),
  promotion: fc.option(fc.record({ branch: fc.stringMatching(/^promotion\/[a-z0-9-]{1,20}$/), head: hex(40) }), {
    nil: undefined,
  }),
})
type RequestInputs = typeof requestInputs extends fc.Arbitrary<infer T> ? T : never

/** A MemoryStorage with a queued, validated production deployment, and a service over it at a fixed clock. */
async function requestWorld(input: RequestInputs) {
  const storage = new MemoryStorage({ now: () => new Date(input.nowMs) })
  const env = (label: string, orgType: 'production' | 'sandbox') =>
    storage.environments.create({
      username: `admin-${orgType}@example.com`,
      alias: null,
      label,
      orgType,
      instanceUrl: null,
      mode: 'sample',
    })
  const prod = await env(input.targetLabel, 'production')
  const dev = await env('Dev', 'sandbox')
  const created = await storage.deployments.create({
    mode: 'sample',
    name: 'Release',
    sourceEnvId: dev.id,
    targetEnvId: prod.id,
    sourceUsername: dev.username,
    targetUsername: prod.username,
    sourceLabel: dev.label,
    targetLabel: prod.label,
    targetOrgType: prod.orgType,
    selectionHash: input.selectionHash,
  })
  await storage.deployments.queue(created.id)
  await storage.deployments.startValidation(created.id, { testLevel: input.testLevel, selectionHash: input.selectionHash })
  await storage.deployments.recordJob(created.id, 'validation', input.validationId)
  await storage.deployments.finishValidation(created.id, {
    status: 'succeeded',
    finishedAt: new Date(input.nowMs).toISOString(),
    quickDeployEligible: true,
    errors: [],
    testFailures: [],
  })

  const promotion: Promotion | null = input.promotion
    ? {
        id: 'P0001',
        projectId: 'proj1',
        sourceStageId: 's1',
        destStageId: 's2',
        storyIds: ['US-0001'],
        branch: input.promotion.branch,
        state: 'awaiting_confirmation',
        isBackPromotion: false,
        deploymentId: created.id,
        createdAt: new Date(input.nowMs).toISOString(),
      }
    : null
  // Promotions come from the generated record; every other namespace is the MemoryStorage's own.
  const view: Storage = Object.create(storage, {
    promotions: {
      value: {
        ...storage.promotions,
        get: async (projectId: string, promotionId: string) =>
          promotion && promotion.projectId === projectId && promotion.id === promotionId ? promotion : null,
      },
    },
  })
  const capture = createBindingCapture({
    getDeployment: (deploymentId) => storage.deployments.get(deploymentId),
    currentSelectionHash: async (deploymentId): Promise<CurrentHashResult> => {
      const deployment = await storage.deployments.get(deploymentId)
      return deployment
        ? { ok: true, hash: deployment.selectionHash }
        : { ok: false, reason: 'not_found', message: 'not found' }
    },
    getPromotion: (projectId, promotionId) => view.promotions.get(projectId, promotionId),
    readPromotionHead: async (record) => (input.promotion && record.branch === input.promotion.branch ? input.promotion.head : null),
  })
  const service = createApprovalService({ storage: () => view, now: () => input.nowMs, capture })
  return { storage, prod, deploymentId: created.id, capture, service }
}

describe('Property 17: request time and expiry', () => {
  it('stores the live binding, requested at the clock, expiring exactly 24 hours later', async () => {
    await fc.assert(
      fc.asyncProperty(requestInputs, async (input) => {
        const w = await requestWorld(input)
        const ref = input.promotion ? { projectId: 'proj1', promotionId: 'P0001' } : undefined
        const live = await w.capture.captureBinding(w.deploymentId, ref)
        expect(live.ok).toBe(true)
        if (!live.ok) return

        const expected: ApprovalBinding = {
          deploymentId: w.deploymentId,
          selectionHash: input.selectionHash,
          validationId: input.validationId,
          targetEnvironmentId: w.prod.id,
          targetLabel: input.targetLabel,
          testLevel: input.testLevel,
          ...(input.promotion ? { promotion: { projectId: 'proj1', promotionId: 'P0001', branchCommit: input.promotion.head } } : {}),
        }
        expect(live.binding).toEqual(expected)

        const result = await w.service.request({
          kind: input.promotion ? 'promotion' : 'deployment',
          deploymentId: w.deploymentId,
          ...(ref ? { promotion: ref } : {}),
          client: input.client,
          agentJobId: input.agentJobId,
        })
        expect(result.ok).toBe(true)
        if (!result.ok) return
        expect(result.created).toBe(true)

        const stored = await w.storage.approvals.get(result.request.id)
        expect(stored).not.toBeNull()
        for (const request of [result.request, stored!]) {
          expect(request.status).toBe('pending')
          expect(request.binding).toEqual(live.binding)
          expect(request.bindingHash).toBe(bindingHash(live.binding))
          expect(request.requestedAt).toBe(new Date(input.nowMs).toISOString())
          expect(Date.parse(request.requestedAt)).toBe(input.nowMs)
          expect(Date.parse(request.expiresAt) - Date.parse(request.requestedAt)).toBe(86_400_000)
          expect(APPROVAL_TTL_MS).toBe(86_400_000)
        }
      }),
      { numRuns: 100 },
    )
  })
})
