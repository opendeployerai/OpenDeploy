// Property 21: Every reachable Approval_Request status sequence follows the
// declared state machine, and final states never change.
//
// **Validates: Requirements 7.15**
//
// Random interleavings of the ApprovalService's public operations (`request`
// for a deployment or a promotion, `get`, `list`, `approve` with the exact or
// a wrong label through the UI or elicitation, `reject`, `expireDue`,
// `recheckForDeployment`) run against one world: a production target, a few
// queued deployments, and one promotion. Between them the clock moves (small
// steps, past the 60-second approved-stale limit, past 24 hours), bound
// values change in a scripted capture (selection, validation, target, test
// level, branch head, unreadable, no current validation, gone), deployments
// start or finish, the promotion changes state, and a crash between the
// `approved` compare-and-set and the start is simulated. The injected runner
// starts, refuses, ends the promotion, or throws, as scripted per step.
//
// Every status write goes through a recording wrapper around
// `approvals.create` and `approvals.transition`. Each recorded change must be
// an edge of APPROVAL_TRANSITIONS from the status recorded before it; after
// every step, each request's stored status must equal its last recorded
// status (no unrecorded change), and a request that reached a final status
// keeps it. Storage-level compare-and-set attempts from `pending` or
// `approved` on a final request return null and change nothing. Runs on
// MemoryStorage and SqliteStorage.

import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { StartResult } from '../../lib/deployments/service'
import type { ConfirmResult, PromotionStepResult } from '../../lib/pipeline/promotion-runner'
import type { PipelineRun, PromotionState } from '../../lib/pipeline/types'
import { AGENT_BACKEND_NAMES, openAgentBackend, type AgentBackend, type AgentBackendName } from '../../lib/storage/agent-contract-harness'
import type { Deployment, Environment, Storage, TestLevel } from '../../lib/storage/types'
import type { BindingCapture, CaptureBindingResult } from './binding'
import {
  APPROVAL_FINAL_STATUSES,
  APPROVAL_TRANSITIONS,
  APPROVAL_TTL_MS,
  canTransitionApproval,
  createApprovalService,
  type ApprovalChannel,
  type ApprovalRunner,
  type ApprovalService,
  type ApprovalStatus,
} from './service'

const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE
const ALL_STATUSES = Object.keys(APPROVAL_TRANSITIONS) as ApprovalStatus[]
const TEST_LEVELS: TestLevel[] = ['RunLocalTests', 'RunAllTestsInOrg', 'NoTestRun']
const LABELS = ['Prod', 'Prod EU']
const WRONG_LABELS = ['prod', 'Prod ', 'PROD', '', 'Prod\u200b']
const SCRIPTED = 'scripted runner failure'

// --- Steps -----------------------------------------------------------------------

type StartMode = 'ok' | 'refuse' | 'ended' | 'throw'
type FailRunMode = 'ok' | 'throw'
type Field = 'selection' | 'validation' | 'target' | 'test_level' | 'branch'
type Readability = 'ok' | 'validation_required' | 'project_unavailable' | 'branch_unavailable' | 'gone'

type Step =
  | { type: 'request'; kind: 'deployment' | 'promotion'; dep: number }
  | { type: 'get'; target: number; failRun: FailRunMode }
  | { type: 'list'; pendingOnly: boolean; failRun: FailRunMode }
  | { type: 'approve'; target: number; exact: boolean; wrong: string; elicitation: boolean; start: StartMode; failRun: FailRunMode }
  | { type: 'reject'; target: number; failRun: FailRunMode }
  | { type: 'expireDue'; failRun: FailRunMode }
  | { type: 'recheck'; dep: number; failRun: FailRunMode }
  | { type: 'advance'; ms: number }
  | { type: 'change'; dep: number; field: Field }
  | { type: 'readability'; dep: number; to: Readability }
  /** `hook`: the state-change hook (`lib/approvals/hooks.ts`) re-checks the deployment's requests right away. */
  | { type: 'deploymentStatus'; dep: number; hook: boolean }
  | { type: 'newDeployment' }
  | { type: 'promotionState'; state: PromotionState; hook: boolean }
  | { type: 'crashApprove'; target: number }

const idx = fc.integer({ min: 0, max: 7 })
const failRunArb = fc.constantFrom<FailRunMode>('ok', 'ok', 'throw')

const stepArb: fc.Arbitrary<Step> = fc.oneof(
  { weight: 6, arbitrary: fc.record({ type: fc.constant('request' as const), kind: fc.constantFrom('deployment' as const, 'promotion' as const), dep: idx }) },
  { weight: 2, arbitrary: fc.record({ type: fc.constant('get' as const), target: idx, failRun: failRunArb }) },
  { weight: 2, arbitrary: fc.record({ type: fc.constant('list' as const), pendingOnly: fc.boolean(), failRun: failRunArb }) },
  {
    weight: 6,
    arbitrary: fc.record({
      type: fc.constant('approve' as const),
      target: idx,
      exact: fc.constantFrom(true, true, true, false),
      wrong: fc.constantFrom(...WRONG_LABELS),
      elicitation: fc.boolean(),
      start: fc.constantFrom<StartMode>('ok', 'ok', 'refuse', 'ended', 'throw'),
      failRun: failRunArb,
    }),
  },
  { weight: 2, arbitrary: fc.record({ type: fc.constant('reject' as const), target: idx, failRun: failRunArb }) },
  { weight: 2, arbitrary: fc.record({ type: fc.constant('expireDue' as const), failRun: failRunArb }) },
  { weight: 2, arbitrary: fc.record({ type: fc.constant('recheck' as const), dep: idx, failRun: failRunArb }) },
  {
    weight: 3,
    arbitrary: fc.record({
      type: fc.constant('advance' as const),
      ms: fc.oneof(
        fc.integer({ min: 0, max: 30_000 }),
        fc.integer({ min: 60_001, max: 5 * MINUTE }),
        fc.integer({ min: HOUR, max: 6 * HOUR }),
        fc.integer({ min: APPROVAL_TTL_MS - 2, max: APPROVAL_TTL_MS + HOUR }),
      ),
    }),
  },
  { weight: 3, arbitrary: fc.record({ type: fc.constant('change' as const), dep: idx, field: fc.constantFrom<Field>('selection', 'validation', 'target', 'test_level', 'branch') }) },
  {
    weight: 1,
    arbitrary: fc.record({
      type: fc.constant('readability' as const),
      dep: idx,
      to: fc.constantFrom<Readability>('ok', 'ok', 'validation_required', 'project_unavailable', 'branch_unavailable', 'gone'),
    }),
  },
  { weight: 2, arbitrary: fc.record({ type: fc.constant('deploymentStatus' as const), dep: idx, hook: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ type: fc.constant('newDeployment' as const) }) },
  {
    weight: 1,
    arbitrary: fc.record({
      type: fc.constant('promotionState' as const),
      state: fc.constantFrom<PromotionState>('awaiting_confirmation', 'awaiting_confirmation', 'deploying', 'failed', 'canceled'),
      hook: fc.boolean(),
    }),
  },
  { weight: 1, arbitrary: fc.record({ type: fc.constant('crashApprove' as const), target: idx }) },
)

// --- World -----------------------------------------------------------------------

type Live = { selection: number; validation: number; target: number; level: number; branch: number; readability: Readability }

type Change = { id: string; from: ApprovalStatus | null; to: ApprovalStatus }

type World = {
  raw: Storage
  backend: AgentBackend
  service: ApprovalService
  prod: Environment
  dev: Environment
  projectId: string
  promotionId: string
  /** Deployments for `kind: 'deployment'` requests; the promotion's deployment is `promotionDeploymentId`. */
  deploymentIds: string[]
  promotionDeploymentId: string
  live: Map<string, Live>
  changes: Change[]
  script: { start: StartMode; failRun: FailRunMode }
}

/** Wraps `approvals.create` and `approvals.transition` so every status write is recorded. */
function recordingStorage(raw: Storage, changes: Change[]): Storage {
  const approvals: Storage['approvals'] = {
    ...raw.approvals,
    create: async (input, audit) => {
      const created = await raw.approvals.create(input, audit)
      changes.push({ id: created.id, from: null, to: created.status })
      return created
    },
    transition: async (id, from, to, patch, audit, guard) => {
      const before = (await raw.approvals.get(id))?.status ?? null
      const next = await raw.approvals.transition(id, from, to, patch, audit, guard)
      if (next) changes.push({ id, from: before, to: next.status })
      return next
    },
  }
  return new Proxy(raw, {
    get(target, prop) {
      if (prop === 'approvals') return approvals
      return Reflect.get(target, prop, target)
    },
  })
}

async function newQueuedDeployment(w: Pick<World, 'raw' | 'prod' | 'dev' | 'live'>): Promise<string> {
  const deployment = await w.raw.deployments.create({
    mode: 'sample',
    name: 'Release',
    sourceEnvId: w.dev.id,
    targetEnvId: w.prod.id,
    sourceUsername: w.dev.username,
    targetUsername: w.prod.username,
    sourceLabel: w.dev.label,
    targetLabel: w.prod.label,
    targetOrgType: 'production',
    selectionHash: 'a'.repeat(64),
  })
  await w.raw.deployments.queue(deployment.id)
  w.live.set(deployment.id, { selection: 0, validation: 0, target: 0, level: 0, branch: 0, readability: 'ok' })
  return deployment.id
}

function capture(w: World): BindingCapture {
  return {
    captureBinding: async (deploymentId, ref): Promise<CaptureBindingResult> => {
      const live = w.live.get(deploymentId)
      if (!live || live.readability === 'gone') return { ok: false, reason: 'not_found', what: 'deployment' }
      if (live.readability === 'project_unavailable') return { ok: false, reason: 'project_unavailable' }
      if (ref && live.readability === 'branch_unavailable') return { ok: false, reason: 'branch_unavailable' }
      const values = {
        deploymentId,
        selectionHash: 'abc'[live.selection % 3].repeat(64),
        targetEnvironmentId: live.target === 0 ? w.prod.id : 'env-moved',
        targetLabel: LABELS[live.target],
        ...(ref ? { promotion: { ...ref, branchCommit: String(live.branch + 1).repeat(40) } } : {}),
      }
      if (live.readability === 'validation_required') return { ok: false, reason: 'validation_required', live: values }
      return {
        ok: true,
        binding: { ...values, validationId: `0Af00000000000${live.validation}`, testLevel: TEST_LEVELS[live.level] },
      }
    },
  }
}

function runner(w: World): ApprovalRunner {
  const failRunNow = async (projectId: string, promotionId: string): Promise<PromotionStepResult> => {
    if (w.script.failRun === 'throw') throw new Error(SCRIPTED)
    const promotion = await w.raw.promotions.setState(projectId, promotionId, 'failed')
    return { ok: true, promotion, run: {} as PipelineRun }
  }
  return {
    startDeployment: async (id): Promise<StartResult> => {
      switch (w.script.start) {
        case 'throw':
          throw new Error(SCRIPTED)
        case 'ok': {
          const started = await w.raw.deployments.markRunning(id, w.backend.clock.iso())
          if (!started.ok) return { ok: false, reason: 'target_busy', message: 'target busy' } as StartResult
          return { ok: true, deployment: started.deployment, plan: 'quick' }
        }
        default:
          return { ok: false, reason: 'gate_failed', reasons: ['validation_stale'], message: 'gate refused' } as unknown as StartResult
      }
    },
    confirmPromotion: async (projectId, promotionId): Promise<ConfirmResult> => {
      switch (w.script.start) {
        case 'throw':
          throw new Error(SCRIPTED)
        case 'ok': {
          const promotion = await w.raw.promotions.setState(projectId, promotionId, 'deploying', { deploymentId: w.promotionDeploymentId })
          return { ok: true, promotion, run: {} as PipelineRun }
        }
        case 'ended': {
          const promotion = await w.raw.promotions.setState(projectId, promotionId, 'failed')
          return { ok: true, promotion, run: {} as PipelineRun }
        }
        default:
          return { ok: false, reason: 'start_blocked', message: 'target busy' } as ConfirmResult
      }
    },
    failRun: (projectId, promotionId) => failRunNow(projectId, promotionId),
  }
}

async function openWorld(name: AgentBackendName): Promise<World> {
  const backend = openAgentBackend(name)
  const raw = backend.storage
  const env = (label: string, orgType: Environment['orgType']) =>
    raw.environments.create({ username: `admin@${label.toLowerCase()}.example`, alias: null, label, orgType, instanceUrl: null, mode: 'sample' })
  const prod = await env('Prod', 'production')
  const dev = await env('Dev', 'sandbox')
  const project = await raw.projects.create({ mode: 'sample', label: 'App', root: '/w/App', defaultPackageDir: 'force-app' })
  const pipeline = await raw.pipelines.save({
    projectId: project.id,
    mainBranch: 'main',
    stages: [
      { environmentId: dev.id, envBranch: 'dev' },
      { environmentId: prod.id, envBranch: 'main' },
    ],
  })
  const live = new Map<string, Live>()
  const partial = { raw, prod, dev, live }
  const promotionDeploymentId = await newQueuedDeployment(partial)
  const promotion = await raw.promotions.create({
    projectId: project.id,
    sourceStageId: pipeline.stages[0].id,
    destStageId: pipeline.stages[1].id,
    storyIds: ['US-0001'],
    isBackPromotion: false,
    destEnvBranch: 'main',
  })
  await raw.promotions.setState(project.id, promotion.id, 'awaiting_confirmation', { deploymentId: promotionDeploymentId })

  const changes: Change[] = []
  const w: World = {
    raw,
    backend,
    service: undefined as unknown as ApprovalService,
    prod,
    dev,
    projectId: project.id,
    promotionId: promotion.id,
    deploymentIds: [await newQueuedDeployment(partial), await newQueuedDeployment(partial)],
    promotionDeploymentId,
    live,
    changes,
    script: { start: 'ok', failRun: 'ok' },
  }
  w.service = createApprovalService({
    storage: () => recordingStorage(raw, changes),
    now: () => backend.clock.ms(),
    capture: capture(w),
    runner: runner(w),
  })
  return w
}

// --- Running a step ---------------------------------------------------------------

const allDeployments = (w: World) => [...w.deploymentIds, w.promotionDeploymentId]

async function pickApproval(w: World, n: number): Promise<string | null> {
  const ids = [...new Set(w.changes.map((c) => c.id))]
  return ids.length === 0 ? null : ids[n % ids.length]
}

const ELICITATION: ApprovalChannel = { kind: 'mcp-elicitation', client: { name: 'claude-code', version: '1.0.0' } }

/** Errors the scripted world can raise on purpose; anything else is a failure of the test. */
function expectedError(error: unknown): boolean {
  if (error instanceof Error && error.message === SCRIPTED) return true
  // A promotion moved back to an active state while the storage refuses it.
  return error instanceof Error && 'constraint' in error
}

async function runStep(w: World, step: Step): Promise<void> {
  const clock = w.backend.clock
  if ('failRun' in step) w.script.failRun = step.failRun
  switch (step.type) {
    case 'request': {
      const promotion = step.kind === 'promotion'
      const deploymentId = promotion ? w.promotionDeploymentId : w.deploymentIds[step.dep % w.deploymentIds.length]
      await w.service.request({
        kind: step.kind,
        deploymentId,
        ...(promotion ? { promotion: { projectId: w.projectId, promotionId: w.promotionId } } : {}),
        client: { name: 'kiro', version: '1.0.0' },
        agentJobId: null,
      })
      return
    }
    case 'get': {
      const id = await pickApproval(w, step.target)
      if (id) await w.service.get(id)
      return
    }
    case 'list':
      await w.service.list(step.pendingOnly ? { status: ['pending'] } : {})
      return
    case 'approve': {
      const id = await pickApproval(w, step.target)
      if (!id) return
      w.script.start = step.start
      const stored = await w.raw.approvals.get(id)
      const label = step.exact ? (stored?.binding.targetLabel ?? '') : step.wrong
      await w.service.approve(id, label, step.elicitation ? ELICITATION : { kind: 'ui' })
      return
    }
    case 'reject': {
      const id = await pickApproval(w, step.target)
      if (id) await w.service.reject(id)
      return
    }
    case 'expireDue':
      await w.service.expireDue()
      return
    case 'recheck': {
      const deps = allDeployments(w)
      await w.service.recheckForDeployment(deps[step.dep % deps.length])
      return
    }
    case 'advance':
      clock.advance(step.ms)
      return
    case 'change': {
      const deps = allDeployments(w)
      const live = w.live.get(deps[step.dep % deps.length])!
      if (step.field === 'selection') live.selection = (live.selection + 1) % 3
      if (step.field === 'validation') live.validation = (live.validation + 1) % 2
      if (step.field === 'target') live.target = (live.target + 1) % 2
      if (step.field === 'test_level') live.level = (live.level + 1) % TEST_LEVELS.length
      if (step.field === 'branch') live.branch = (live.branch + 1) % 2
      return
    }
    case 'readability': {
      const deps = allDeployments(w)
      w.live.get(deps[step.dep % deps.length])!.readability = step.to
      return
    }
    case 'deploymentStatus': {
      const deps = allDeployments(w)
      const id = deps[step.dep % deps.length]
      const deployment = (await w.raw.deployments.get(id)) as Deployment
      if (deployment.status === 'queued') await w.raw.deployments.markRunning(id, clock.iso())
      else if (deployment.status === 'running') {
        await w.raw.deployments.finish(id, {
          status: 'succeeded',
          finishedAt: clock.iso(),
          steps: [],
          errors: [],
          testFailures: [],
          failureMessage: null,
        })
      }
      if (step.hook) await w.service.recheckForDeployment(id)
      return
    }
    case 'newDeployment':
      if (w.deploymentIds.length < 5) w.deploymentIds.push(await newQueuedDeployment(w))
      return
    case 'promotionState':
      await w.raw.promotions.setState(w.projectId, w.promotionId, step.state, { deploymentId: w.promotionDeploymentId })
      if (step.hook) await w.service.recheckForDeployment(w.promotionDeploymentId)
      return
    case 'crashApprove': {
      // A crash between the `approved` compare-and-set and the start (R7.10): the row is left approved.
      const id = await pickApproval(w, step.target)
      if (!id) return
      await recordingStorage(w.raw, w.changes).approvals.transition(id, ['pending'], 'approved', {
        decidedAt: clock.iso(),
        approverChannel: 'ui',
      })
      return
    }
  }
}

// --- Checks -------------------------------------------------------------------------

/** Storage-level compare-and-set from `pending` or `approved` on a final request changes nothing. */
async function checkFinalIsAbsorbing(w: World, id: string, status: ApprovalStatus): Promise<void> {
  const before = await w.raw.approvals.get(id)
  for (const to of ALL_STATUSES) {
    expect(await w.raw.approvals.transition(id, ['pending'], to, {})).toBeNull()
    expect(await w.raw.approvals.transition(id, ['approved'], to, {})).toBeNull()
  }
  const after = await w.raw.approvals.get(id)
  expect(after?.status).toBe(status)
  expect(after).toEqual(before)
}

type Coverage = Record<string, number>

async function runSequence(name: AgentBackendName, steps: Step[], coverage: Coverage): Promise<void> {
  const w = await openWorld(name)
  try {
    /** id -> every status the request has had, in order. */
    const history = new Map<string, ApprovalStatus[]>()
    let consumed = 0

    for (const step of steps) {
      try {
        await runStep(w, step)
      } catch (error) {
        if (!expectedError(error)) throw error
      }

      // Every recorded change since the last step is an edge from the status before it.
      for (const change of w.changes.slice(consumed)) {
        const seen = history.get(change.id)
        if (change.from === null) {
          expect(seen).toBeUndefined()
          expect(change.to).toBe('pending')
          history.set(change.id, ['pending'])
          continue
        }
        expect(seen).toBeDefined()
        const last = seen![seen!.length - 1]
        expect(change.from).toBe(last)
        expect(canTransitionApproval(last, change.to), `${change.id}: ${last} -> ${change.to}`).toBe(true)
        seen!.push(change.to)
        coverage[`${last}->${change.to}`] = (coverage[`${last}->${change.to}`] ?? 0) + 1
      }
      const newlyFinal = new Set(
        w.changes
          .slice(consumed)
          .filter((c) => APPROVAL_FINAL_STATUSES.includes(c.to))
          .map((c) => c.id),
      )
      consumed = w.changes.length

      // After the step, the stored status of each request is its last recorded one.
      const stored = await w.raw.approvals.list()
      expect(stored.map((r) => r.id).sort()).toEqual([...history.keys()].sort())
      for (const row of stored) {
        const seen = history.get(row.id)!
        expect(row.status).toBe(seen[seen.length - 1])
        // Once final, every later status in the history is the same one.
        const firstFinal = seen.findIndex((s) => APPROVAL_FINAL_STATUSES.includes(s))
        if (firstFinal >= 0) expect(seen.slice(firstFinal + 1)).toEqual([])
      }
      for (const id of newlyFinal) await checkFinalIsAbsorbing(w, id, history.get(id)!.at(-1)!)
    }

    for (const [id, seen] of history) {
      const last = seen[seen.length - 1]
      if (APPROVAL_FINAL_STATUSES.includes(last)) await checkFinalIsAbsorbing(w, id, last)
    }
  } finally {
    w.backend.dispose()
  }
}

describe('APPROVAL_TRANSITIONS', () => {
  it('declares the diagram: pending and approved are the only statuses with outgoing edges', () => {
    expect([...APPROVAL_FINAL_STATUSES].sort()).toEqual(
      ['canceled', 'consumed', 'expired', 'failed_to_start', 'invalidated', 'rejected'].sort(),
    )
    expect(APPROVAL_TRANSITIONS.approved).toEqual(['consumed', 'failed_to_start'])
    expect([...APPROVAL_TRANSITIONS.pending].sort()).toEqual(['approved', 'canceled', 'expired', 'invalidated', 'rejected'])
  })
})

describe.each(AGENT_BACKEND_NAMES)('Property 21: approval state machine (%s)', (name) => {
  it('every status change is a declared edge and final statuses never change', async () => {
    const coverage: Coverage = {}
    await fc.assert(
      fc.asyncProperty(fc.array(stepArb, { minLength: 8, maxLength: 30, size: 'max' }), (steps) => runSequence(name, steps, coverage)),
      { numRuns: 100 },
    )
    // Every edge of the diagram was exercised, so the property is not vacuous.
    for (const [from, tos] of Object.entries(APPROVAL_TRANSITIONS)) {
      for (const to of tos) expect(coverage[`${from}->${to}`] ?? 0, `${from}->${to}`).toBeGreaterThan(0)
    }
  }, 300_000)
})
