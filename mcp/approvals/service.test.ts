import { describe, expect, it } from 'vitest'
import type { CurrentHashResult, StartResult } from '../../lib/deployments/service'
import type { ConfirmResult } from '../../lib/pipeline/promotion-runner'
import type { PipelineRun, Promotion } from '../../lib/pipeline/types'
import { MemoryStorage } from '../../lib/storage/memory'
import type { Deployment, Environment, Storage } from '../../lib/storage/types'
import { createBindingCapture } from './binding'
import {
  APPROVAL_TTL_MS,
  APPROVED_STALE_MS,
  createApprovalService,
  EXPIRED_RUN_REASON,
  INTERRUPTED_REASON,
  REJECTED_RUN_REASON,
  type ApprovalRunner,
  type ApprovalService,
} from './service'

const STORED_HASH = 'a'.repeat(64)
const EDITED_HASH = 'b'.repeat(64)
const HEAD_1 = '1'.repeat(40)
const HEAD_2 = '2'.repeat(40)
const START = Date.parse('2026-05-04T12:00:00.000Z')
const CLIENT = { name: 'claude-code', version: '1.2.3' }

type World = {
  storage: MemoryStorage
  clock: { ms: number }
  prod: Environment
  dev: Environment
  onDisk: Map<string, string>
  gone: Set<string>
  promotions: Map<string, Promotion>
  heads: Map<string, string | null>
  /** Deployments whose Local_Project cannot be read right now. */
  unreadable: Set<string>
  runner: FakeRunner
  service: ApprovalService
}

type FakeRunner = ApprovalRunner & {
  calls: unknown[][]
  /** What `startDeployment` answers after recording the call; defaults to a started quick deploy. */
  startResult: (id: string) => Promise<StartResult>
  confirmResult: () => Promise<ConfirmResult>
}

function fakeRunner(storage: MemoryStorage, clock: { ms: number }): FakeRunner {
  const runner: FakeRunner = {
    calls: [],
    startResult: async (id) => {
      await storage.deployments.markRunning(id, new Date(clock.ms).toISOString())
      return { ok: true, deployment: (await storage.deployments.get(id))!, plan: 'quick' }
    },
    confirmResult: async () => {
      throw new Error('confirmPromotion was not expected')
    },
    startDeployment: async (id, options) => {
      runner.calls.push(['start', id, options])
      return runner.startResult(id)
    },
    confirmPromotion: async (projectId, promotionId, typedLabel) => {
      runner.calls.push(['confirm', projectId, promotionId, typedLabel])
      return runner.confirmResult()
    },
    failRun: async (projectId, promotionId, reason) => {
      runner.calls.push(['failRun', projectId, promotionId, reason])
      return { ok: false, reason: 'wrong_state', message: 'not used' }
    },
  }
  return runner
}

async function world(): Promise<World> {
  const clock = { ms: START }
  const storage = new MemoryStorage({ now: () => new Date(clock.ms) })
  const env = (label: string, orgType: Environment['orgType']) =>
    storage.environments.create({
      username: `admin@${label.toLowerCase()}.example`,
      alias: null,
      label,
      orgType,
      instanceUrl: null,
      mode: 'sample',
    })
  const prod = await env('Prod', 'production')
  const dev = await env('Dev', 'sandbox')
  const onDisk = new Map<string, string>()
  const gone = new Set<string>()
  const promotions = new Map<string, Promotion>()
  const heads = new Map<string, string | null>()
  const unreadable = new Set<string>()
  const runner = fakeRunner(storage, clock)

  // Promotions come from this map; every other namespace is the MemoryStorage's own.
  const view: Storage = Object.create(storage, {
    promotions: {
      value: {
        ...storage.promotions,
        get: async (projectId: string, id: string) => promotions.get(`${projectId}/${id}`) ?? null,
      },
    },
  })
  const capture = createBindingCapture({
    getDeployment: async (id) => (gone.has(id) ? null : storage.deployments.get(id)),
    currentSelectionHash: async (id): Promise<CurrentHashResult> => {
      const deployment = gone.has(id) ? null : await storage.deployments.get(id)
      if (!deployment) return { ok: false, reason: 'not_found', message: 'not found' }
      if (unreadable.has(id)) return { ok: false, reason: 'project_unavailable', cause: 'missing_root', message: 'project folder missing' }
      return { ok: true, hash: onDisk.get(id) ?? deployment.selectionHash }
    },
    getPromotion: (projectId, id) => view.promotions.get(projectId, id),
    readPromotionHead: async (promotion) => heads.get(promotion.branch) ?? null,
  })
  const service = createApprovalService({ storage: () => view, now: () => clock.ms, capture, runner })
  return { storage, clock, prod, dev, onDisk, gone, promotions, heads, unreadable, runner, service }
}

async function deployment(
  w: World,
  target: Environment = w.prod,
  queue = true,
  source: Environment = w.dev,
): Promise<Deployment> {
  const created = await w.storage.deployments.create({
    mode: 'sample',
    name: 'Release',
    sourceEnvId: source.id,
    targetEnvId: target.id,
    sourceUsername: source.username,
    targetUsername: target.username,
    sourceLabel: source.label,
    targetLabel: target.label,
    targetOrgType: target.orgType,
    selectionHash: STORED_HASH,
  })
  if (queue) await w.storage.deployments.queue(created.id)
  return created
}

async function validate(w: World, id: string, jobId = '0Af000000000001', hash = STORED_HASH): Promise<void> {
  await w.storage.deployments.startValidation(id, { testLevel: 'RunLocalTests', selectionHash: hash })
  await w.storage.deployments.recordJob(id, 'validation', jobId)
  await w.storage.deployments.finishValidation(id, {
    status: 'succeeded',
    finishedAt: new Date(w.clock.ms).toISOString(),
    quickDeployEligible: true,
    errors: [],
    testFailures: [],
  })
}

async function validated(w: World): Promise<Deployment> {
  const d = await deployment(w)
  await validate(w, d.id)
  return d
}

const ask = (deploymentId: string, agentJobId: string | null = 'job_aaaaaaaaaaaa') =>
  ({ kind: 'deployment', deploymentId, client: CLIENT, agentJobId }) as const

async function approvalAudit(w: World) {
  return (await w.storage.agentAudit.list({ kind: 'approval', limit: 50 })).items
}

describe('ApprovalService.request', () => {
  it('creates a pending request bound to the live values, expiring 24 hours later, with a created entry', async () => {
    const w = await world()
    const d = await validated(w)
    const result = await w.service.request(ask(d.id))

    expect(result).toMatchObject({
      ok: true,
      created: true,
      request: {
        id: 'AP0001',
        kind: 'deployment',
        status: 'pending',
        binding: {
          deploymentId: d.id,
          selectionHash: STORED_HASH,
          validationId: '0Af000000000001',
          targetEnvironmentId: w.prod.id,
          targetLabel: 'Prod',
          testLevel: 'RunLocalTests',
        },
        clientIdentity: CLIENT,
        agentJobId: 'job_aaaaaaaaaaaa',
        requestedAt: '2026-05-04T12:00:00.000Z',
        expiresAt: '2026-05-05T12:00:00.000Z',
      },
    })
    const entries = await approvalAudit(w)
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({
      approvalEvent: 'created',
      channel: 'agent',
      approvalId: 'AP0001',
      deploymentId: d.id,
      clientName: 'claude-code',
      jobId: 'job_aaaaaaaaaaaa',
    })
  })

  it('refuses with validation_required when no succeeded validation matches the current selection', async () => {
    const w = await world()
    const unvalidated = await deployment(w)
    expect(await w.service.request(ask(unvalidated.id))).toEqual({
      ok: false,
      reason: 'validation_required',
      nextAction: 'call validate_deployment',
    })

    const edited = await validated(w)
    w.onDisk.set(edited.id, EDITED_HASH)
    expect(await w.service.request(ask(edited.id))).toMatchObject({ ok: false, reason: 'validation_required' })
    expect(await w.storage.approvals.list()).toEqual([])
  })

  it('refuses not_found, target_not_production, and wrong_status', async () => {
    const w = await world()
    expect(await w.service.request(ask('nope'))).toEqual({ ok: false, reason: 'not_found' })

    const toDev = await deployment(w, w.dev, true, w.prod)
    await validate(w, toDev.id)
    expect(await w.service.request(ask(toDev.id))).toEqual({ ok: false, reason: 'target_not_production' })

    const draft = await deployment(w, w.prod, false)
    await validate(w, draft.id)
    expect(await w.service.request(ask(draft.id))).toEqual({ ok: false, reason: 'wrong_status' })
    expect(await w.storage.approvals.list()).toEqual([])
  })

  it('returns the existing pending request for the same binding instead of creating another', async () => {
    const w = await world()
    const d = await validated(w)
    const first = await w.service.request(ask(d.id))
    const second = await w.service.request(ask(d.id, 'job_bbbbbbbbbbbb'))
    expect(second).toMatchObject({ ok: true, created: false, request: { id: 'AP0001' } })
    expect(first.ok && second.ok && second.request).toEqual(first.ok && first.request)
    expect(await w.storage.approvals.list()).toHaveLength(1)
    expect(await approvalAudit(w)).toHaveLength(1)
  })

  it('creates a new request once the earlier one for the same binding has expired', async () => {
    const w = await world()
    const d = await validated(w)
    await w.service.request(ask(d.id))
    w.clock.ms = START + APPROVAL_TTL_MS
    const again = await w.service.request(ask(d.id))
    expect(again).toMatchObject({ ok: true, created: true, request: { id: 'AP0002', status: 'pending' } })
    expect((await w.storage.approvals.get('AP0001'))?.status).toBe('expired')
  })
})

describe('ApprovalService.get and list (evaluate)', () => {
  it('keeps a request pending until exactly 24 hours, then marks it expired with a system entry', async () => {
    const w = await world()
    const d = await validated(w)
    await w.service.request(ask(d.id))

    w.clock.ms = START + APPROVAL_TTL_MS - 1
    expect((await w.service.get('AP0001'))?.status).toBe('pending')

    w.clock.ms = START + APPROVAL_TTL_MS
    expect((await w.service.get('AP0001'))?.status).toBe('expired')
    // A final status never changes on later reads.
    w.onDisk.set(d.id, EDITED_HASH)
    expect(await w.service.get('AP0001')).toMatchObject({ status: 'expired', invalidatedBy: null })

    const events = (await approvalAudit(w)).map((e) => [e.approvalEvent, e.channel])
    expect(events).toEqual([
      ['expired', 'system'],
      ['created', 'agent'],
    ])
  })

  it('invalidates with the first changed field: selection before validation', async () => {
    const w = await world()
    const d = await validated(w)
    await w.service.request(ask(d.id))
    // The files changed and a new validation ran: both differ, selection is reported.
    w.onDisk.set(d.id, EDITED_HASH)
    await validate(w, d.id, '0Af000000000002', EDITED_HASH)
    expect(await w.service.get('AP0001')).toMatchObject({ status: 'invalidated', invalidatedBy: 'selection' })
    expect((await approvalAudit(w))[0]).toMatchObject({ approvalEvent: 'invalidated', channel: 'system', approvalId: 'AP0001' })
  })

  it('invalidates with validation when only the validation changed', async () => {
    const w = await world()
    const d = await validated(w)
    await w.service.request(ask(d.id))
    await validate(w, d.id, '0Af000000000002')
    expect(await w.service.get('AP0001')).toMatchObject({ status: 'invalidated', invalidatedBy: 'validation' })
  })

  it('invalidates with deployment_gone when the deployment no longer exists', async () => {
    const w = await world()
    const d = await validated(w)
    await w.service.request(ask(d.id))
    w.gone.add(d.id)
    expect(await w.service.get('AP0001')).toMatchObject({ status: 'invalidated', invalidatedBy: 'deployment_gone' })
  })

  it('list re-checks each row and drops rows that left the requested status', async () => {
    const w = await world()
    const a = await validated(w)
    const b = await validated(w)
    await w.service.request(ask(a.id))
    await w.service.request(ask(b.id))
    w.onDisk.set(a.id, EDITED_HASH)

    expect((await w.service.list({ status: ['pending'] })).map((r) => r.id)).toEqual(['AP0002'])
    const all = await w.service.list()
    expect(all.map((r) => [r.id, r.status])).toEqual([
      ['AP0002', 'pending'],
      ['AP0001', 'invalidated'],
    ])
    expect(await w.service.get('missing')).toBeNull()
  })
})

async function pending(w: World): Promise<Deployment> {
  const d = await validated(w)
  await w.service.request(ask(d.id))
  return d
}

describe('ApprovalService.approve', () => {
  it('starts the deployment through the run gate with the typed label and bound test level, then consumes', async () => {
    const w = await world()
    const d = await pending(w)
    w.clock.ms += 60_000

    const result = await w.service.approve('AP0001', 'Prod', { kind: 'ui' })
    expect(result).toMatchObject({
      ok: true,
      plan: 'quick',
      deployment: { id: d.id, status: 'running' },
      request: {
        status: 'consumed',
        approverChannel: 'ui',
        decidedAt: '2026-05-04T12:01:00.000Z',
      },
    })
    expect(w.runner.calls).toEqual([['start', d.id, { typedLabel: 'Prod', testLevel: 'RunLocalTests' }]])
    const entries = await approvalAudit(w)
    expect(entries[0]).toMatchObject({ approvalEvent: 'approved', channel: 'ui', approvalId: 'AP0001', deploymentId: d.id })
    // A consumed request cannot be approved again.
    expect(await w.service.approve('AP0001', 'Prod', { kind: 'ui' })).toEqual({ ok: false, reason: 'not_pending' })
    expect(w.runner.calls).toHaveLength(1)
  })

  it('refuses a label that is not byte for byte the target label and keeps the request pending', async () => {
    const w = await world()
    await pending(w)
    for (const typed of ['prod', 'Prod ', ' Prod', 'PROD', '']) {
      expect(await w.service.approve('AP0001', typed, { kind: 'ui' })).toEqual({ ok: false, reason: 'label_mismatch' })
    }
    expect((await w.storage.approvals.get('AP0001'))?.status).toBe('pending')
    expect(w.runner.calls).toEqual([])
  })

  it('marks failed_to_start with the gate reasons and leaves the deployment queued when the gate refuses', async () => {
    const w = await world()
    const d = await pending(w)
    w.runner.startResult = async () =>
      ({
        ok: false,
        reason: 'gate_failed',
        reasons: ['target_unavailable'],
        runningDeployment: null,
        loginCommands: { source: null, target: null },
        message: 'Prod is not connected.',
      }) as StartResult

    const result = await w.service.approve('AP0001', 'Prod', { kind: 'ui' })
    expect(result).toMatchObject({
      ok: false,
      reason: 'failed_to_start',
      gateReasons: ['target_unavailable'],
      request: { status: 'failed_to_start', failureReasons: ['target_unavailable'] },
    })
    expect((await w.storage.deployments.get(d.id))?.status).toBe('queued')
    const events = (await approvalAudit(w)).map((e) => [e.approvalEvent, e.channel])
    expect(events).toEqual([
      ['failed_to_start', 'ui'],
      ['approved', 'ui'],
      ['created', 'agent'],
    ])
  })

  it('records the elicitation channel and client', async () => {
    const w = await world()
    await pending(w)
    const result = await w.service.approve('AP0001', 'Prod', { kind: 'mcp-elicitation', client: CLIENT })
    expect(result).toMatchObject({ ok: true, request: { status: 'consumed', approverChannel: 'mcp-elicitation' } })
    expect((await approvalAudit(w))[0]).toMatchObject({
      approvalEvent: 'approved',
      channel: 'mcp-elicitation',
      clientName: 'claude-code',
      clientVersion: '1.2.3',
    })
  })

  it('refuses an expired or invalidated request without starting anything', async () => {
    const w = await world()
    const a = await pending(w)
    const b = await validated(w)
    await w.service.request(ask(b.id))
    w.onDisk.set(b.id, EDITED_HASH)
    expect(await w.service.approve('AP0002', 'Prod', { kind: 'ui' })).toEqual({
      ok: false,
      reason: 'invalidated',
      invalidatedBy: 'selection',
    })
    w.clock.ms = START + APPROVAL_TTL_MS
    expect(await w.service.approve('AP0001', 'Prod', { kind: 'ui' })).toEqual({ ok: false, reason: 'expired' })
    expect(await w.service.approve('missing', 'Prod', { kind: 'ui' })).toEqual({ ok: false, reason: 'not_found' })
    expect(w.runner.calls).toEqual([])
    expect((await w.storage.deployments.get(a.id))?.status).toBe('queued')
  })

  it('refuses while the binding cannot be re-read, and the request stays pending', async () => {
    const w = await world()
    const d = await pending(w)
    w.unreadable.add(d.id)
    expect(await w.service.approve('AP0001', 'Prod', { kind: 'ui' })).toEqual({ ok: false, reason: 'project_unavailable' })
    expect((await w.storage.approvals.get('AP0001'))?.status).toBe('pending')
    expect(w.runner.calls).toEqual([])
  })
})

describe('ApprovalService.reject', () => {
  it('marks the request rejected with a ui entry and leaves the deployment queued', async () => {
    const w = await world()
    const d = await pending(w)
    const result = await w.service.reject('AP0001')
    expect(result).toMatchObject({ ok: true, request: { status: 'rejected', decidedAt: '2026-05-04T12:00:00.000Z' } })
    expect((await w.storage.deployments.get(d.id))?.status).toBe('queued')
    expect((await approvalAudit(w))[0]).toMatchObject({ approvalEvent: 'rejected', channel: 'ui', approvalId: 'AP0001' })
    expect(w.runner.calls).toEqual([])

    expect(await w.service.reject('AP0001')).toEqual({ ok: false, reason: 'not_pending' })
    expect(await w.service.approve('AP0001', 'Prod', { kind: 'ui' })).toEqual({ ok: false, reason: 'not_pending' })
    expect(await w.service.reject('missing')).toEqual({ ok: false, reason: 'not_found' })
  })
})

describe('promotion approvals', () => {
  function promotionFor(deploymentId: string, state: Promotion['state'] = 'awaiting_confirmation'): Promotion {
    return {
      id: 'P0001',
      projectId: 'proj1',
      sourceStageId: 's1',
      destStageId: 's2',
      storyIds: ['US-0001'],
      branch: 'promotion/P0001-main',
      state,
      isBackPromotion: false,
      deploymentId,
      createdAt: '2026-05-04T12:00:00.000Z',
    }
  }
  const askPromotion = (deploymentId: string) =>
    ({
      kind: 'promotion',
      deploymentId,
      promotion: { projectId: 'proj1', promotionId: 'P0001' },
      client: CLIENT,
      agentJobId: null,
    }) as const

  it('binds the Promotion_Branch head and invalidates with branch_commit when it moves', async () => {
    const w = await world()
    const d = await validated(w)
    w.promotions.set('proj1/P0001', promotionFor(d.id))
    w.heads.set('promotion/P0001-main', HEAD_1)

    const result = await w.service.request(askPromotion(d.id))
    expect(result).toMatchObject({
      ok: true,
      created: true,
      request: { kind: 'promotion', binding: { promotion: { projectId: 'proj1', promotionId: 'P0001', branchCommit: HEAD_1 } } },
    })
    expect((await approvalAudit(w))[0]).toMatchObject({ projectId: 'proj1', promotionId: 'P0001' })

    w.heads.set('promotion/P0001-main', HEAD_2)
    expect(await w.service.get('AP0001')).toMatchObject({ status: 'invalidated', invalidatedBy: 'branch_commit' })
  })

  async function pendingPromotion(w: World): Promise<Deployment> {
    const d = await validated(w)
    w.promotions.set('proj1/P0001', promotionFor(d.id))
    w.heads.set('promotion/P0001-main', HEAD_1)
    await w.service.request(askPromotion(d.id))
    return d
  }

  it('approves through PromotionRunner.confirm with the typed label', async () => {
    const w = await world()
    const d = await pendingPromotion(w)
    w.runner.confirmResult = async () => ({
      ok: true,
      promotion: promotionFor(d.id, 'deploying'),
      run: {} as PipelineRun,
    })
    const result = await w.service.approve('AP0001', 'Prod', { kind: 'ui' })
    expect(result).toMatchObject({ ok: true, plan: 'quick', request: { status: 'consumed' } })
    expect(w.runner.calls).toEqual([['confirm', 'proj1', 'P0001', 'Prod']])
  })

  it('marks failed_to_start when confirm refuses', async () => {
    const w = await world()
    await pendingPromotion(w)
    w.runner.confirmResult = async () => ({ ok: false, reason: 'start_blocked', message: 'Prod is busy.' })
    expect(await w.service.approve('AP0001', 'Prod', { kind: 'ui' })).toMatchObject({
      ok: false,
      reason: 'failed_to_start',
      gateReasons: ['start_blocked'],
    })
  })

  it('refuses when the Promotion_Branch head cannot be read', async () => {
    const w = await world()
    await pendingPromotion(w)
    w.heads.set('promotion/P0001-main', null)
    expect(await w.service.approve('AP0001', 'Prod', { kind: 'ui' })).toEqual({ ok: false, reason: 'branch_unavailable' })
    expect((await w.storage.approvals.get('AP0001'))?.status).toBe('pending')
  })

  it('rejecting fails the Pipeline_Run with "rejected by the Local_User"', async () => {
    const w = await world()
    const d = await pendingPromotion(w)
    expect(await w.service.reject('AP0001')).toMatchObject({ ok: true, request: { status: 'rejected' } })
    expect(REJECTED_RUN_REASON).toBe('rejected by the Local_User')
    expect(w.runner.calls).toEqual([['failRun', 'proj1', 'P0001', 'rejected by the Local_User']])
    expect((await w.storage.deployments.get(d.id))?.status).toBe('queued')
  })

  it('refuses a promotion that is not waiting for confirmation, or that is missing', async () => {
    const w = await world()
    const d = await validated(w)
    expect(await w.service.request(askPromotion(d.id))).toEqual({ ok: false, reason: 'not_found' })
    w.promotions.set('proj1/P0001', promotionFor(d.id, 'validating'))
    expect(await w.service.request(askPromotion(d.id))).toEqual({ ok: false, reason: 'wrong_status' })
  })
})

describe('ApprovalService.expireDue', () => {
  /** Moves AP0001 to `approved` as a crashed `approve` would leave it. */
  async function strand(w: World): Promise<void> {
    const at = new Date(w.clock.ms).toISOString()
    await w.storage.approvals.transition('AP0001', ['pending'], 'approved', { decidedAt: at, approverChannel: 'ui' })
  }

  it('expires pending rows at exactly 24 hours with a system entry and leaves the deployment queued', async () => {
    const w = await world()
    const d = await pending(w)

    w.clock.ms = START + APPROVAL_TTL_MS - 1
    expect(await w.service.expireDue()).toBe(0)
    expect((await w.storage.approvals.get('AP0001'))?.status).toBe('pending')

    w.clock.ms = START + APPROVAL_TTL_MS
    expect(await w.service.expireDue()).toBe(1)
    expect((await w.storage.approvals.get('AP0001'))?.status).toBe('expired')
    expect((await w.storage.deployments.get(d.id))?.status).toBe('queued')
    expect((await approvalAudit(w))[0]).toMatchObject({ approvalEvent: 'expired', channel: 'system', approvalId: 'AP0001' })
    expect(w.runner.calls).toEqual([])

    // A second run finds nothing left to do.
    expect(await w.service.expireDue()).toBe(0)
    expect(await approvalAudit(w)).toHaveLength(2)
  })

  it('fails an expired promotion approval\'s Pipeline_Run with "approval expired"', async () => {
    const w = await world()
    const d = await validated(w)
    w.promotions.set('proj1/P0001', {
      id: 'P0001',
      projectId: 'proj1',
      sourceStageId: 's1',
      destStageId: 's2',
      storyIds: ['US-0001'],
      branch: 'promotion/P0001-main',
      state: 'awaiting_confirmation',
      isBackPromotion: false,
      deploymentId: d.id,
      createdAt: '2026-05-04T12:00:00.000Z',
    })
    w.heads.set('promotion/P0001-main', HEAD_1)
    await w.service.request({
      kind: 'promotion',
      deploymentId: d.id,
      promotion: { projectId: 'proj1', promotionId: 'P0001' },
      client: CLIENT,
      agentJobId: null,
    })

    w.clock.ms = START + APPROVAL_TTL_MS
    expect(await w.service.expireDue()).toBe(1)
    expect(EXPIRED_RUN_REASON).toBe('approval expired')
    expect(w.runner.calls).toEqual([['failRun', 'proj1', 'P0001', 'approval expired']])
    expect((await w.storage.deployments.get(d.id))?.status).toBe('queued')
  })

  it('leaves an approved row alone for 60 seconds, then marks it failed_to_start when the deployment never started', async () => {
    const w = await world()
    const d = await pending(w)
    await strand(w)

    w.clock.ms = START + APPROVED_STALE_MS
    await w.service.expireDue()
    expect((await w.storage.approvals.get('AP0001'))?.status).toBe('approved')

    w.clock.ms = START + APPROVED_STALE_MS + 1
    expect(await w.service.expireDue()).toBe(0)
    expect(await w.storage.approvals.get('AP0001')).toMatchObject({
      status: 'failed_to_start',
      failureReasons: [INTERRUPTED_REASON],
    })
    expect(INTERRUPTED_REASON).toBe('interrupted before start')
    expect((await w.storage.deployments.get(d.id))?.status).toBe('queued')
    expect((await approvalAudit(w))[0]).toMatchObject({ approvalEvent: 'failed_to_start', channel: 'system', approvalId: 'AP0001' })
  })

  it('marks a stranded approved row consumed when its deployment is already running', async () => {
    const w = await world()
    const d = await pending(w)
    await strand(w)
    await w.storage.deployments.markRunning(d.id, new Date(w.clock.ms).toISOString())

    w.clock.ms = START + APPROVED_STALE_MS + 1
    await w.service.expireDue()
    expect((await w.storage.approvals.get('AP0001'))?.status).toBe('consumed')
    // Only the `created` entry: `consumed` writes none, as in `approve`.
    expect((await approvalAudit(w)).map((e) => e.approvalEvent)).toEqual(['created'])
  })
})
