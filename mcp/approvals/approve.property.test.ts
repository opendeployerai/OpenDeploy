// Property 20: Approval only succeeds with an exact label match on a
// still-valid binding, and never leaves a window where the binding can change
// unnoticed.
//
// **Validates: Requirements 7.7, 7.8**
//
// A pending request is stored directly with a random binding (deployment or
// promotion) for a real queued deployment. The live binding comes from a
// scripted capture over a mutable live state. Changes to that state (each
// bound value toggled, the project or branch made unreadable or readable
// again, everything restored) and clock moves are injected at three points:
// before `approve`, right after the evaluate capture (between evaluate and the
// re-capture), and right after the re-capture (between the re-capture and the
// compare-and-set). The clock starts near the 24-hour expiry. The typed label
// is the exact label or a near miss (case, whitespace, NBSP, zero-width
// space, Unicode normalization form, prefix) or a random string.
//
// An independent oracle walks the same stages and gives the expected result.
// The runner starts iff the label is byte-exact, the binding captured at the
// re-capture equals the stored one, and the expiry has not passed at the
// compare-and-set. When it starts, the stored request is `approved` at that
// moment and its binding equals the live values of the re-capture; afterwards
// it is `consumed` or `failed_to_start`. A second property runs concurrent
// approves of one id (Promise.all) and checks that at most one start happens.
// Both run on MemoryStorage and SqliteStorage.

import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { StartResult } from '../../lib/deployments/service'
import type { ConfirmResult, PromotionStepResult } from '../../lib/pipeline/promotion-runner'
import type { PipelineRun, Promotion } from '../../lib/pipeline/types'
import {
  AGENT_BACKEND_NAMES,
  openAgentBackend,
  type AgentBackend,
  type AgentBackendName,
} from '../../lib/storage/agent-contract-harness'
import type { Environment, TestLevel } from '../../lib/storage/types'
import {
  bindingHash,
  type ApprovalBinding,
  type ApprovalInvalidation,
  type BindingCapture,
  type CaptureBindingResult,
} from './binding'
import {
  APPROVAL_TTL_MS,
  EXPIRED_RUN_REASON,
  createApprovalService,
  type ApprovalRequest,
  type ApprovalRunner,
  type ApprovalService,
  type ApproveResult,
} from './service'

const TEST_LEVELS: TestLevel[] = ['NoTestRun', 'RunLocalTests', 'RunAllTestsInOrg']
const LABELS = ['Prod', 'Production', 'Prod EU', 'Produção', 'Café Prod', 'prod']

// --- Generators ------------------------------------------------------------------

type BindingShape = Omit<ApprovalBinding, 'deploymentId'>

const bindingShapeArb: fc.Arbitrary<BindingShape> = fc
  .record({
    selection: fc.constantFrom('a', 'b', 'c'),
    validationId: fc.constantFrom('0Af000000000001', '0Af000000000002'),
    targetEnvironmentId: fc.constantFrom('env-prod', 'env-prod-eu'),
    targetLabel: fc.constantFrom(...LABELS),
    testLevel: fc.constantFrom(...TEST_LEVELS),
    promotion: fc.option(
      fc.record({
        projectId: fc.constantFrom('proj1', 'proj2'),
        promotionId: fc.constantFrom('P0001', 'P0042'),
        branchCommit: fc.constantFrom('1', '2').map((c) => c.repeat(40)),
      }),
      { nil: undefined },
    ),
  })
  .map(({ selection, promotion, ...rest }) => ({
    ...rest,
    selectionHash: selection.repeat(64),
    ...(promotion ? { promotion } : {}),
  }))

/** A typed string for `label`: the label itself, a near miss, or anything. */
function typedLabelArb(label: string): fc.Arbitrary<string> {
  const swapFirstCase = (s: string) =>
    s[0] === s[0].toUpperCase() ? s[0].toLowerCase() + s.slice(1) : s[0].toUpperCase() + s.slice(1)
  const variants = [
    label.toUpperCase(),
    label.toLowerCase(),
    swapFirstCase(label),
    ` ${label}`,
    `${label} `,
    `${label}\n`,
    `\t${label}`,
    label.replace(' ', '  '),
    label.replace(' ', '\u00a0'),
    `${label}\u200b`,
    label.normalize('NFD'),
    label.normalize('NFKC'),
  ]
  return fc.oneof(
    { weight: 4, arbitrary: fc.constant(label) },
    { weight: 4, arbitrary: fc.constantFrom(...variants) },
    { weight: 1, arbitrary: fc.integer({ min: 0, max: label.length - 1 }).map((k) => label.slice(0, k)) },
    { weight: 1, arbitrary: fc.string({ maxLength: 12 }) },
  )
}

type OpKind =
  | 'selection'
  | 'validation'
  | 'target_id'
  | 'target_label'
  | 'test_level'
  | 'branch'
  | 'project_unreadable'
  | 'branch_unreadable'
  | 'readable'
  | 'restore'

const OP_KINDS: OpKind[] = [
  'selection',
  'validation',
  'target_id',
  'target_label',
  'test_level',
  'branch',
  'project_unreadable',
  'branch_unreadable',
  'readable',
  'restore',
]

/** Changes injected at one point: usually none, so the approve path is reached often. */
const opsArb: fc.Arbitrary<OpKind[]> = fc.oneof(
  { weight: 3, arbitrary: fc.constant([] as OpKind[]) },
  { weight: 2, arbitrary: fc.array(fc.constantFrom(...OP_KINDS), { minLength: 1, maxLength: 2 }) },
)

/**
 * Clock offset from the request time at the start of `approve`: well inside,
 * right at the edge, and 1 ms before the expiry, so that the small clock moves
 * between the captures reach an expiry at the compare-and-set often enough.
 */
const startOffsetArb = fc.oneof(
  { weight: 2, arbitrary: fc.integer({ min: 0, max: APPROVAL_TTL_MS - 10 }) },
  { weight: 2, arbitrary: fc.integer({ min: APPROVAL_TTL_MS - 6, max: APPROVAL_TTL_MS + 1 }) },
  { weight: 1, arbitrary: fc.constant(APPROVAL_TTL_MS - 1) },
)
const advanceArb = fc.oneof(fc.constant(0), fc.integer({ min: 0, max: 3 }))

// --- Live state and capture ------------------------------------------------------

type Unreadable = null | 'project_unavailable' | 'branch_unavailable'
type Live = { binding: ApprovalBinding; unreadable: Unreadable }

const cloneBinding = (b: ApprovalBinding): ApprovalBinding => ({
  ...b,
  ...(b.promotion ? { promotion: { ...b.promotion } } : {}),
})
const nextTestLevel = (level: TestLevel) => TEST_LEVELS[(TEST_LEVELS.indexOf(level) + 1) % TEST_LEVELS.length]

/** Applies one change. Value changes toggle between the stored value and another, so A-B-A happens too. */
function applyOp(live: Live, stored: ApprovalBinding, op: OpKind): void {
  const b = live.binding
  const toggle = <T>(current: T, original: T, other: T): T => (current === original ? other : original)
  switch (op) {
    case 'selection':
      b.selectionHash = toggle(b.selectionHash, stored.selectionHash, 'f'.repeat(64))
      return
    case 'validation':
      b.validationId = toggle(b.validationId, stored.validationId, `${stored.validationId}X`)
      return
    case 'target_id':
      b.targetEnvironmentId = toggle(b.targetEnvironmentId, stored.targetEnvironmentId, 'env-other')
      return
    case 'target_label':
      b.targetLabel = toggle(b.targetLabel, stored.targetLabel, `${stored.targetLabel} 2`)
      return
    case 'test_level':
      b.testLevel = toggle(b.testLevel, stored.testLevel, nextTestLevel(stored.testLevel))
      return
    case 'branch':
      if (b.promotion && stored.promotion) {
        b.promotion.branchCommit = toggle(b.promotion.branchCommit, stored.promotion.branchCommit, 'e'.repeat(40))
      }
      return
    case 'project_unreadable':
      live.unreadable = 'project_unavailable'
      return
    case 'branch_unreadable':
      if (stored.promotion && live.unreadable === null) live.unreadable = 'branch_unavailable'
      return
    case 'readable':
      live.unreadable = null
      return
    case 'restore':
      live.binding = cloneBinding(stored)
      live.unreadable = null
      return
  }
}

function snapshot(live: Live): CaptureBindingResult {
  if (live.unreadable) return { ok: false, reason: live.unreadable }
  return { ok: true, binding: cloneBinding(live.binding) }
}

// --- Oracle --------------------------------------------------------------------

type Seen = { kind: 'same' } | { kind: 'unreadable'; reason: 'project_unavailable' | 'branch_unavailable' } | { kind: 'changed'; field: ApprovalInvalidation }

/** Independent comparison of a live state with the stored binding, in the fixed check order. */
function compare(live: Live, stored: ApprovalBinding): Seen {
  if (live.unreadable) return { kind: 'unreadable', reason: live.unreadable }
  const b = live.binding
  const order: [boolean, ApprovalInvalidation][] = [
    [b.selectionHash !== stored.selectionHash, 'selection'],
    [b.validationId !== stored.validationId, 'validation'],
    [b.targetEnvironmentId !== stored.targetEnvironmentId || b.targetLabel !== stored.targetLabel, 'target'],
    [b.testLevel !== stored.testLevel, 'test_level'],
    [b.promotion?.branchCommit !== stored.promotion?.branchCommit, 'branch_commit'],
  ]
  const first = order.find(([changed]) => changed)
  return first ? { kind: 'changed', field: first[1] } : { kind: 'same' }
}

type Expected = {
  result: Partial<ApproveResult> & { ok: boolean; reason?: string }
  status: ApprovalRequest['status']
  starts: 0 | 1
  /** The live binding the re-capture saw, when the runner is expected to start. */
  recaptured: ApprovalBinding | null
}

type Scenario = {
  shape: BindingShape
  typed: string
  before: OpKind[]
  startOffsetMs: number
  afterEval: OpKind[]
  afterEvalAdvanceMs: number
  afterRecapture: OpKind[]
  afterRecaptureAdvanceMs: number
  startOk: boolean
}

function oracle(s: Scenario, stored: ApprovalBinding, requestedMs: number): Expected {
  const expiresMs = requestedMs + APPROVAL_TTL_MS
  const live: Live = { binding: cloneBinding(stored), unreadable: null }
  for (const op of s.before) applyOp(live, stored, op)
  let now = requestedMs + s.startOffsetMs
  const none = { recaptured: null, starts: 0 as const }

  // evaluate: expiry first, then the binding (an unreadable capture leaves it pending).
  if (now >= expiresMs) return { ...none, result: { ok: false, reason: 'expired' }, status: 'expired' }
  const atEval = compare(live, stored)
  if (atEval.kind === 'changed') {
    return { ...none, result: { ok: false, reason: 'invalidated', invalidatedBy: atEval.field }, status: 'invalidated' }
  }
  for (const op of s.afterEval) applyOp(live, stored, op)
  now += s.afterEvalAdvanceMs

  // R7.7: byte-for-byte label check against the bound label.
  if (s.typed !== stored.targetLabel) return { ...none, result: { ok: false, reason: 'label_mismatch' }, status: 'pending' }

  // R7.8: re-capture.
  const atRecapture = compare(live, stored)
  if (atRecapture.kind === 'unreadable') return { ...none, result: { ok: false, reason: atRecapture.reason }, status: 'pending' }
  if (atRecapture.kind === 'changed') {
    return { ...none, result: { ok: false, reason: 'invalidated', invalidatedBy: atRecapture.field }, status: 'invalidated' }
  }
  const recaptured = cloneBinding(live.binding)
  for (const op of s.afterRecapture) applyOp(live, stored, op)
  now += s.afterRecaptureAdvanceMs

  // Compare-and-set with expires_at > now.
  if (now >= expiresMs) return { ...none, result: { ok: false, reason: 'expired' }, status: 'expired' }
  return s.startOk
    ? { result: { ok: true }, status: 'consumed', starts: 1, recaptured }
    : { result: { ok: false, reason: 'failed_to_start' }, status: 'failed_to_start', starts: 1, recaptured }
}

// --- World ---------------------------------------------------------------------

type StartCall = { id: string; typedLabel: string; storedAtStart: ApprovalRequest | null }

type Harness = {
  backend: AgentBackend
  prod: Environment
  dev: Environment
}

type Run = {
  service: ApprovalService
  starts: StartCall[]
  failRuns: { projectId: string; promotionId: string; reason: string }[]
  captures: CaptureBindingResult[]
  live: Live
  /** Called after the n-th capture (1-based) has read the live state. */
  afterCapture: (n: number) => void
  startOk: { value: boolean }
}

function makeRun(h: Harness, approvalId: () => string, stored: ApprovalBinding): Run {
  const storage = h.backend.storage
  const clock = h.backend.clock
  const run: Run = {
    service: undefined as unknown as ApprovalService,
    starts: [],
    failRuns: [],
    captures: [],
    live: { binding: cloneBinding(stored), unreadable: null },
    afterCapture: () => {},
    startOk: { value: true },
  }
  const capture: BindingCapture = {
    captureBinding: async () => {
      const result = snapshot(run.live)
      run.captures.push(result)
      run.afterCapture(run.captures.length)
      return result
    },
  }
  const record = async (typedLabel: string) => {
    run.starts.push({ id: stored.deploymentId, typedLabel, storedAtStart: await storage.approvals.get(approvalId()) })
  }
  const runner: ApprovalRunner = {
    startDeployment: async (id, options): Promise<StartResult> => {
      await record(options.typedLabel)
      if (run.startOk.value) return { ok: true, deployment: (await storage.deployments.get(id))!, plan: 'quick' }
      return { ok: false, reason: 'wrong_status', status: 'queued', message: 'Only queued deployments can be started.' }
    },
    confirmPromotion: async (_projectId, _promotionId, typedLabel): Promise<ConfirmResult> => {
      await record(typedLabel)
      if (!run.startOk.value) return { ok: false, reason: 'start_blocked', message: 'target busy' }
      // Only the state is read by the service.
      return { ok: true, promotion: { state: 'deploying' } as Promotion, run: {} as PipelineRun }
    },
    // Lazy expiry inside approve ends a promotion's run (R7.13): record it.
    failRun: async (projectId, promotionId, reason): Promise<PromotionStepResult> => {
      run.failRuns.push({ projectId, promotionId, reason })
      return { ok: true, promotion: { state: 'failed' } as Promotion, run: {} as PipelineRun }
    },
  }
  run.service = createApprovalService({ storage: () => storage, now: () => clock.ms(), capture, runner })
  return run
}

async function openHarness(name: AgentBackendName): Promise<Harness> {
  const backend = openAgentBackend(name)
  const env = (label: string, orgType: Environment['orgType']) =>
    backend.storage.environments.create({
      username: `admin@${label.toLowerCase()}.example`,
      alias: null,
      label,
      orgType,
      instanceUrl: null,
      mode: 'sample',
    })
  return { backend, prod: await env('Prod', 'production'), dev: await env('Dev', 'sandbox') }
}

/** A queued deployment and a pending approval bound to it, requested at the current clock. */
async function seed(h: Harness, shape: BindingShape): Promise<{ request: ApprovalRequest; requestedMs: number }> {
  const storage = h.backend.storage
  const deployment = await storage.deployments.create({
    mode: 'sample',
    name: 'Release',
    sourceEnvId: h.dev.id,
    targetEnvId: h.prod.id,
    sourceUsername: h.dev.username,
    targetUsername: h.prod.username,
    sourceLabel: h.dev.label,
    targetLabel: h.prod.label,
    targetOrgType: 'production',
    selectionHash: shape.selectionHash,
  })
  await storage.deployments.queue(deployment.id)
  const binding: ApprovalBinding = { deploymentId: deployment.id, ...shape }
  const requestedMs = h.backend.clock.ms()
  const request = await storage.approvals.create({
    kind: binding.promotion ? 'promotion' : 'deployment',
    binding,
    bindingHash: bindingHash(binding),
    clientIdentity: { name: 'claude-code', version: '1.0.0' },
    agentJobId: null,
    requestedAt: new Date(requestedMs).toISOString(),
    expiresAt: new Date(requestedMs + APPROVAL_TTL_MS).toISOString(),
  })
  return { request, requestedMs }
}

const scenarioArb: fc.Arbitrary<Scenario> = bindingShapeArb.chain((shape) =>
  fc.record({
    shape: fc.constant(shape),
    typed: typedLabelArb(shape.targetLabel),
    before: opsArb,
    startOffsetMs: startOffsetArb,
    afterEval: opsArb,
    afterEvalAdvanceMs: advanceArb,
    afterRecapture: opsArb,
    afterRecaptureAdvanceMs: advanceArb,
    startOk: fc.boolean(),
  }),
)

// --- Properties ------------------------------------------------------------------

describe.each(AGENT_BACKEND_NAMES)('Property 20: approve atomicity (%s)', (name) => {
  let h: Harness
  beforeAll(async () => {
    h = await openHarness(name)
  })
  afterAll(() => h.backend.dispose())

  it('starts iff the label is exact, the re-captured binding is unchanged, and the expiry has not passed at the compare-and-set', async () => {
    // How often the interesting paths were reached, so the property is not vacuous.
    const seen = { started: 0, expiredAtCas: 0, changedAfterRecapture: 0, mismatch: 0 }
    await fc.assert(
      fc.asyncProperty(scenarioArb, async (s) => {
        const clock = h.backend.clock
        // Each run starts well after the previous one's expiry.
        clock.advance(3 * APPROVAL_TTL_MS)
        const { request, requestedMs } = await seed(h, s.shape)
        const stored = request.binding
        const run = makeRun(h, () => request.id, stored)
        run.startOk.value = s.startOk

        for (const op of s.before) applyOp(run.live, stored, op)
        clock.set(requestedMs + s.startOffsetMs)
        run.afterCapture = (n) => {
          if (n === 1) {
            for (const op of s.afterEval) applyOp(run.live, stored, op)
            clock.advance(s.afterEvalAdvanceMs)
          } else if (n === 2) {
            for (const op of s.afterRecapture) applyOp(run.live, stored, op)
            clock.advance(s.afterRecaptureAdvanceMs)
          }
        }

        const result = await run.service.approve(request.id, s.typed, { kind: 'ui' })
        const expected = oracle(s, stored, requestedMs)
        const after = await h.backend.storage.approvals.get(request.id)

        expect(result).toMatchObject(expected.result)
        expect(after?.status).toBe(expected.status)
        expect(run.starts).toHaveLength(expected.starts)
        // The stored binding never changes.
        expect(after?.binding).toEqual(stored)
        expect(after?.bindingHash).toBe(request.bindingHash)
        // Only the lazy expiry of a promotion's request ends its run, once, with "approval expired".
        const promo = stored.promotion
        expect(run.failRuns).toEqual(
          expected.status === 'expired' && promo
            ? [{ projectId: promo.projectId, promotionId: promo.promotionId, reason: EXPIRED_RUN_REASON }]
            : [],
        )

        if (s.typed !== stored.targetLabel) expect(run.starts).toEqual([])
        if (expected.starts === 1) {
          const call = run.starts[0]
          expect(call.typedLabel).toBe(stored.targetLabel)
          // At the start, the request is approved and bound to what the re-capture saw.
          expect(call.storedAtStart?.status).toBe('approved')
          expect(call.storedAtStart?.binding).toEqual(expected.recaptured)
          expect(run.captures[1]).toEqual({ ok: true, binding: expected.recaptured })
          expect(bindingHash(expected.recaptured!)).toBe(request.bindingHash)
          seen.started++
          if (s.afterRecapture.length > 0) seen.changedAfterRecapture++
        }
        if (result.ok === false && result.reason === 'label_mismatch') seen.mismatch++
        if (result.ok === false && result.reason === 'expired' && run.captures.length === 2) seen.expiredAtCas++
      }),
      { numRuns: 200 },
    )
    expect(seen.started).toBeGreaterThan(0)
    expect(seen.expiredAtCas).toBeGreaterThan(0)
    expect(seen.changedAfterRecapture).toBeGreaterThan(0)
    expect(seen.mismatch).toBeGreaterThan(0)
  }, 240_000)

  it('starts at most once for concurrent approves of the same id', async () => {
    let racedStarts = 0
    await fc.assert(
      fc.asyncProperty(
        bindingShapeArb.chain((shape) =>
          fc.record({
            shape: fc.constant(shape),
            typed: fc.array(typedLabelArb(shape.targetLabel), { minLength: 2, maxLength: 4 }),
            // A change injected after the n-th capture of all callers together (0: none).
            changeAfter: fc.integer({ min: 0, max: 8 }),
            change: fc.constantFrom(...OP_KINDS),
            startOk: fc.boolean(),
          }),
        ),
        async ({ shape, typed, changeAfter, change, startOk }) => {
          const clock = h.backend.clock
          clock.advance(3 * APPROVAL_TTL_MS)
          const { request } = await seed(h, shape)
          const stored = request.binding
          const run = makeRun(h, () => request.id, stored)
          run.startOk.value = startOk
          run.afterCapture = (n) => {
            if (n === changeAfter) applyOp(run.live, stored, change)
          }

          const results = await Promise.all(typed.map((t) => run.service.approve(request.id, t, { kind: 'ui' })))
          const after = await h.backend.storage.approvals.get(request.id)

          expect(run.starts.length).toBeLessThanOrEqual(1)
          const winners = results.filter((r) => r.ok || r.reason === 'failed_to_start')
          expect(winners).toHaveLength(run.starts.length)
          // Only an exact label can start anything.
          results.forEach((r, i) => {
            if (typed[i] !== stored.targetLabel) expect(r).toMatchObject({ ok: false })
            if (r.ok || r.reason === 'failed_to_start') expect(typed[i]).toBe(stored.targetLabel)
          })
          if (run.starts.length === 1) {
            if (typed.filter((t) => t === stored.targetLabel).length > 1) racedStarts++
            expect(run.starts[0].storedAtStart?.status).toBe('approved')
            expect(after?.status).toBe(startOk ? 'consumed' : 'failed_to_start')
          } else {
            expect(['pending', 'invalidated']).toContain(after?.status)
            // No exact-label caller saw an unchanged binding all the way to the compare-and-set.
            expect(results.some((r) => r.ok)).toBe(false)
          }
          if (!typed.includes(stored.targetLabel)) {
            expect(run.starts).toEqual([])
            expect(after?.status === 'pending' || after?.status === 'invalidated').toBe(true)
          }
        },
      ),
      { numRuns: 150 },
    )
    // Several exact-label callers raced and one of them started.
    expect(racedStarts).toBeGreaterThan(0)
  }, 240_000)
})
