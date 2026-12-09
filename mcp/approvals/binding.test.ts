import { describe, expect, it } from 'vitest'
import type { CurrentHashResult } from '../../lib/deployments/service'
import type { Promotion } from '../../lib/pipeline/types'
import { MemoryStorage } from '../../lib/storage/memory'
import type { Deployment, Environment } from '../../lib/storage/types'
import { bindingHash, canonicalBindingJson, createBindingCapture, type ApprovalBinding } from './binding'
import { APPROVAL_FINAL_STATUSES, APPROVAL_TRANSITIONS, canTransitionApproval } from './service'

const STORED_HASH = 'a'.repeat(64)
const EDITED_HASH = 'b'.repeat(64)
const HEAD_1 = '1'.repeat(40)
const HEAD_2 = '2'.repeat(40)

type World = {
  storage: MemoryStorage
  prod: Environment
  dev: Environment
  /** The hash the deployment service reports right now, keyed by deployment id (files on disk). */
  onDisk: Map<string, string>
  promotions: Map<string, Promotion>
  heads: Map<string, string | null>
  capture: ReturnType<typeof createBindingCapture>
}

async function world(): Promise<World> {
  const storage = new MemoryStorage({ now: () => new Date('2026-05-04T12:00:00.000Z') })
  const prod = await storage.environments.create({
    username: 'admin@prod.example',
    alias: null,
    label: 'Prod',
    orgType: 'production',
    instanceUrl: null,
    mode: 'sample',
  })
  const dev = await storage.environments.create({
    username: 'admin@dev.example',
    alias: null,
    label: 'Dev',
    orgType: 'sandbox',
    instanceUrl: null,
    mode: 'sample',
  })
  const onDisk = new Map<string, string>()
  const promotions = new Map<string, Promotion>()
  const heads = new Map<string, string | null>()
  const capture = createBindingCapture({
    getDeployment: (id) => storage.deployments.get(id),
    currentSelectionHash: async (id): Promise<CurrentHashResult> => {
      const deployment = await storage.deployments.get(id)
      if (!deployment) return { ok: false, reason: 'not_found', message: 'not found' }
      return { ok: true, hash: onDisk.get(id) ?? deployment.selectionHash }
    },
    getPromotion: async (projectId, promotionId) => promotions.get(`${projectId}/${promotionId}`) ?? null,
    readPromotionHead: async (promotion) => heads.get(promotion.branch) ?? null,
  })
  return { storage, prod, dev, onDisk, promotions, heads, capture }
}

/** A queued production deployment with a finished validation of `validatedHash`. */
async function validated(w: World, validatedHash = STORED_HASH, outcome: 'succeeded' | 'failed' = 'succeeded'): Promise<Deployment> {
  const deployment = await w.storage.deployments.create({
    mode: 'sample',
    name: 'Release',
    sourceEnvId: w.dev.id,
    targetEnvId: w.prod.id,
    sourceUsername: w.dev.username,
    targetUsername: w.prod.username,
    sourceLabel: w.dev.label,
    targetLabel: w.prod.label,
    targetOrgType: 'production',
    selectionHash: STORED_HASH,
  })
  await w.storage.deployments.queue(deployment.id)
  await w.storage.deployments.startValidation(deployment.id, { testLevel: 'RunLocalTests', selectionHash: validatedHash })
  await w.storage.deployments.recordJob(deployment.id, 'validation', '0Af000000000001')
  await w.storage.deployments.finishValidation(deployment.id, {
    status: outcome,
    finishedAt: '2026-05-04T12:00:00.000Z',
    quickDeployEligible: true,
    errors: [],
    testFailures: [],
  })
  return (await w.storage.deployments.get(deployment.id))!
}

function promotionFor(deploymentId: string | null): Promotion {
  return {
    id: 'P0001',
    projectId: 'proj1',
    sourceStageId: 's1',
    destStageId: 's2',
    storyIds: ['US-0001'],
    branch: 'promotion/P0001-main',
    state: 'awaiting_confirmation',
    isBackPromotion: false,
    deploymentId,
    createdAt: '2026-05-04T12:00:00.000Z',
  }
}

describe('captureBinding', () => {
  it('binds the current hash, the succeeded validation, the target, and the test level', async () => {
    const w = await world()
    const deployment = await validated(w)
    const result = await w.capture.captureBinding(deployment.id)
    expect(result).toEqual({
      ok: true,
      binding: {
        deploymentId: deployment.id,
        selectionHash: STORED_HASH,
        validationId: '0Af000000000001',
        targetEnvironmentId: w.prod.id,
        targetLabel: 'Prod',
        testLevel: 'RunLocalTests',
      },
    })
  })

  it('needs a new validation when the files on disk changed after the validation', async () => {
    const w = await world()
    const deployment = await validated(w)
    w.onDisk.set(deployment.id, EDITED_HASH)
    const result = await w.capture.captureBinding(deployment.id)
    expect(result).toEqual({
      ok: false,
      reason: 'validation_required',
      live: { deploymentId: deployment.id, selectionHash: EDITED_HASH, targetEnvironmentId: w.prod.id, targetLabel: 'Prod' },
    })
  })

  it('needs a new validation when the last validation failed', async () => {
    const w = await world()
    const deployment = await validated(w, STORED_HASH, 'failed')
    const result = await w.capture.captureBinding(deployment.id)
    expect(result).toMatchObject({ ok: false, reason: 'validation_required' })
  })

  it('reports a missing deployment', async () => {
    const w = await world()
    expect(await w.capture.captureBinding('nope')).toEqual({ ok: false, reason: 'not_found', what: 'deployment' })
  })

  it('binds the Promotion_Branch head for a promotion, and follows it when it moves', async () => {
    const w = await world()
    const deployment = await validated(w)
    const promotion = promotionFor(deployment.id)
    w.promotions.set('proj1/P0001', promotion)
    w.heads.set(promotion.branch, HEAD_1)

    const first = await w.capture.captureBinding(deployment.id, { projectId: 'proj1', promotionId: 'P0001' })
    expect(first.ok && first.binding.promotion).toEqual({ projectId: 'proj1', promotionId: 'P0001', branchCommit: HEAD_1 })

    w.heads.set(promotion.branch, HEAD_2)
    const second = await w.capture.captureBinding(deployment.id, { projectId: 'proj1', promotionId: 'P0001' })
    expect(second.ok && second.binding.promotion?.branchCommit).toBe(HEAD_2)
    expect(first.ok && second.ok && bindingHash(first.binding) !== bindingHash(second.binding)).toBe(true)
  })

  it('refuses a promotion of another deployment and an unreadable branch head', async () => {
    const w = await world()
    const deployment = await validated(w)
    const ref = { projectId: 'proj1', promotionId: 'P0001' }

    w.promotions.set('proj1/P0001', promotionFor('other'))
    expect(await w.capture.captureBinding(deployment.id, ref)).toEqual({ ok: false, reason: 'not_found', what: 'promotion' })

    w.promotions.set('proj1/P0001', promotionFor(deployment.id))
    expect(await w.capture.captureBinding(deployment.id, ref)).toEqual({ ok: false, reason: 'branch_unavailable' })
  })
})

describe('bindingHash', () => {
  const binding: ApprovalBinding = {
    deploymentId: 'd1',
    selectionHash: STORED_HASH,
    validationId: '0Af000000000001',
    targetEnvironmentId: 'e1',
    targetLabel: 'Prod',
    testLevel: 'RunLocalTests',
    promotion: { projectId: 'proj1', promotionId: 'P0001', branchCommit: HEAD_1 },
  }

  it('does not depend on the order keys were inserted', () => {
    const reordered = {
      promotion: { branchCommit: HEAD_1, promotionId: 'P0001', projectId: 'proj1' },
      testLevel: 'RunLocalTests',
      targetLabel: 'Prod',
      targetEnvironmentId: 'e1',
      validationId: '0Af000000000001',
      selectionHash: STORED_HASH,
      deploymentId: 'd1',
    } as ApprovalBinding
    expect(canonicalBindingJson(reordered)).toBe(canonicalBindingJson(binding))
    expect(bindingHash(reordered)).toBe(bindingHash(binding))
    expect(bindingHash(binding)).toMatch(/^[0-9a-f]{64}$/)
  })

  it('changes when any bound value changes', () => {
    const base = bindingHash(binding)
    const variants: ApprovalBinding[] = [
      { ...binding, selectionHash: EDITED_HASH },
      { ...binding, validationId: '0Af000000000002' },
      { ...binding, targetEnvironmentId: 'e2' },
      { ...binding, targetLabel: 'Production' },
      { ...binding, testLevel: 'RunAllTestsInOrg' },
      { ...binding, promotion: { ...binding.promotion!, branchCommit: HEAD_2 } },
      { ...binding, promotion: undefined },
    ]
    for (const variant of variants) expect(bindingHash(variant)).not.toBe(base)
  })
})

describe('APPROVAL_TRANSITIONS', () => {
  it('follows the state diagram, and final statuses have no outgoing edge', () => {
    expect(canTransitionApproval('pending', 'approved')).toBe(true)
    expect(canTransitionApproval('approved', 'consumed')).toBe(true)
    expect(canTransitionApproval('approved', 'failed_to_start')).toBe(true)
    expect(canTransitionApproval('pending', 'consumed')).toBe(false)
    expect(canTransitionApproval('approved', 'rejected')).toBe(false)
    expect([...APPROVAL_FINAL_STATUSES].sort()).toEqual(
      ['canceled', 'consumed', 'expired', 'failed_to_start', 'invalidated', 'rejected'],
    )
    for (const status of APPROVAL_FINAL_STATUSES) expect(APPROVAL_TRANSITIONS[status]).toEqual([])
  })
})
