// Property 44: Approval lifecycle entries match the status transitions.
//
// **Validates: Requirements 23.3**
//
// A random sequence of calls runs against a real ApprovalService and a real
// AgentJobService (for `cancel_job` on a job waiting for approval): request,
// get, list, approve with the exact or a wrong label through the UI or MCP
// elicitation, reject, expireDue, recheckForDeployment, job cancel by the
// requesting or another client, clock moves, changes to the live binding
// (selection, validation, test level, unreadable project, validation
// required), deployments moved to running, and runner outcomes (started,
// refused, thrown, or hung between `approved` and the start).
//
// The storage handed to both services records every successful
// `approvals.create` and every `approvals.transition` that returned a row.
// After each call the recorded transitions are checked against the raw stored
// statuses (each is an edge of the state machine and together they explain
// every status change), and the `approval` entries appended to the
// Agent_Activity_Log during the call are compared, in order, with the
// transitions: exactly one entry per change into created, approved, rejected,
// expired, invalidated, failed_to_start, or canceled, none for consumed, none
// for a call that changed nothing, and each entry's approval id, event,
// channel, client, session, job id, and related ids match. Earlier entries
// never change. Runs on MemoryStorage and SqliteStorage.

import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { CancelResult, StartResult } from '../../lib/deployments/service'
import {
  AGENT_BACKEND_NAMES,
  jobInput,
  openAgentBackend,
  type AgentBackend,
  type AgentBackendName,
} from '../../lib/storage/agent-contract-harness'
import type { Environment, Storage, TestLevel } from '../../lib/storage/types'
import type { AuditEntry } from '../audit'
import { createAgentJobService, type AgentJobService } from '../jobs/service'
import type { ClientIdentity } from '../tool'
import type { BindingCapture, CaptureBindingResult } from './binding'
import {
  APPROVAL_TTL_MS,
  canTransitionApproval,
  createApprovalService,
  type ApprovalRequest,
  type ApprovalRunner,
  type ApprovalService,
  type ApprovalStatus,
} from './service'

const CLIENTS: ClientIdentity[] = [
  { name: 'claude-code', version: '1.0.0' },
  { name: 'cursor', version: '0.4.2' },
]
const DEPLOYMENTS = 3
const TARGET_LABEL = 'Prod'
const WRONG_LABELS = ['prod', 'Prod ', ' Prod', 'PROD', 'Production', '']
const SESSION_ID = 'session-1'

// --- Operations ------------------------------------------------------------------

type BindingChange = 'selection' | 'validation' | 'test_level' | 'unreadable' | 'validation_required' | 'restore'
type RunnerOutcome = 'started' | 'refused' | 'thrown' | 'hung'
type Channel = 'ui' | 'mcp-elicitation'

type Op =
  | { kind: 'request'; dep: number; client: number }
  | { kind: 'get'; ref: number }
  | { kind: 'list'; filter: 'all' | 'pending' | 'deployment'; dep: number }
  | { kind: 'approve'; ref: number; label: string | null; channel: Channel; client: number }
  | { kind: 'reject'; ref: number }
  | { kind: 'expireDue' }
  | { kind: 'recheck'; dep: number }
  | { kind: 'advance'; ms: number }
  | { kind: 'binding'; dep: number; change: BindingChange }
  | { kind: 'runner'; outcome: RunnerOutcome }
  | { kind: 'jobCancel'; ref: number; client: number }
  | { kind: 'markRunning'; dep: number }

const dep = fc.integer({ min: 0, max: DEPLOYMENTS - 1 })
/** Counts back from the newest request, which is usually the one still pending. */
const ref = fc.oneof({ weight: 3, arbitrary: fc.constant(0) }, { weight: 2, arbitrary: fc.nat({ max: 7 }) })
const client = fc.integer({ min: 0, max: CLIENTS.length - 1 })

const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 6, arbitrary: fc.record({ kind: fc.constant('request' as const), dep, client }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('get' as const), ref }) },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant('list' as const),
      filter: fc.constantFrom('all' as const, 'pending' as const, 'deployment' as const),
      dep,
    }),
  },
  {
    weight: 6,
    arbitrary: fc.record({
      kind: fc.constant('approve' as const),
      ref,
      // null: the exact label.
      label: fc.oneof({ weight: 3, arbitrary: fc.constant(null) }, { weight: 1, arbitrary: fc.constantFrom(...WRONG_LABELS) }),
      channel: fc.constantFrom<Channel>('ui', 'mcp-elicitation'),
      client,
    }),
  },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('reject' as const), ref }) },
  { weight: 3, arbitrary: fc.constant({ kind: 'expireDue' as const }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('recheck' as const), dep }) },
  {
    weight: 5,
    arbitrary: fc.record({
      kind: fc.constant('advance' as const),
      ms: fc.constantFrom(30_000, 61_000, 3_600_000, 12 * 3_600_000, APPROVAL_TTL_MS - 1_000, APPROVAL_TTL_MS, APPROVAL_TTL_MS + 1),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant('binding' as const),
      dep,
      change: fc.constantFrom<BindingChange>('selection', 'validation', 'test_level', 'unreadable', 'validation_required', 'restore'),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant('runner' as const),
      outcome: fc.constantFrom<RunnerOutcome>('started', 'refused', 'thrown', 'hung', 'hung'),
    }),
  },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('jobCancel' as const), ref, client }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('markRunning' as const), dep }) },
)

/**
 * A start interrupted after `approved` and resolved by the sweep: request, a
 * hung runner, an exact-label approve of the newest request, more than 60 s,
 * then expireDue. Random ops alone reach this order rarely, and it is the only
 * way to a `failed_to_start` entry with the `system` channel.
 */
const interruptedStartArb: fc.Arbitrary<Op[]> = fc
  .record({ dep, client, channel: fc.constantFrom<Channel>('ui', 'mcp-elicitation') })
  .map(({ dep: d, client: c, channel }): Op[] => [
    { kind: 'request', dep: d, client: c },
    { kind: 'runner', outcome: 'hung' },
    { kind: 'approve', ref: 0, label: null, channel, client: c },
    { kind: 'advance', ms: 61_000 },
    { kind: 'expireDue' },
  ])

/** Mostly single random ops, with an occasional interrupted start among them. */
const opsArb: fc.Arbitrary<Op[]> = fc
  .array(
    fc.oneof(
      { weight: 12, arbitrary: opArb.map((op) => [op]) },
      { weight: 1, arbitrary: interruptedStartArb },
    ),
    { minLength: 1, maxLength: 36, size: 'max' },
  )
  .map((chunks) => chunks.flat())

// --- Recording storage -------------------------------------------------------------

type Transition = { approvalId: string; to: ApprovalStatus | 'created' }

/** The same storage, with every status change that `approvals` reports recorded in `log`. */
function recordingStorage(real: Storage, log: Transition[]): Storage {
  const approvals = real.approvals
  const create: Storage['approvals']['create'] = async (input, audit) => {
    const created = await approvals.create(input, audit)
    log.push({ approvalId: created.id, to: 'created' })
    return created
  }
  const transition: Storage['approvals']['transition'] = async (id, from, to, patch, audit, guard) => {
    const next = await approvals.transition(id, from, to, patch, audit, guard)
    if (next) log.push({ approvalId: id, to })
    return next
  }
  const wrapped = new Proxy(approvals, {
    get(target, key) {
      if (key === 'create') return create
      if (key === 'transition') return transition
      const value = Reflect.get(target, key, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  return new Proxy(real, {
    get(target, key) {
      if (key === 'approvals') return wrapped
      const value = Reflect.get(target, key, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

// --- World -------------------------------------------------------------------------

type Live = {
  selectionHash: string
  validationId: string
  testLevel: TestLevel
  unreadable: boolean
  validationRequired: boolean
}

const INITIAL_LIVE: Live = {
  selectionHash: 'a'.repeat(64),
  validationId: '0Af000000000001',
  testLevel: 'RunLocalTests',
  unreadable: false,
  validationRequired: false,
}

function changeLive(live: Live, change: BindingChange): void {
  switch (change) {
    case 'selection':
      live.selectionHash = live.selectionHash === INITIAL_LIVE.selectionHash ? 'b'.repeat(64) : INITIAL_LIVE.selectionHash
      return
    case 'validation':
      live.validationId = live.validationId === INITIAL_LIVE.validationId ? '0Af000000000002' : INITIAL_LIVE.validationId
      return
    case 'test_level':
      live.testLevel = live.testLevel === 'RunLocalTests' ? 'RunAllTestsInOrg' : 'RunLocalTests'
      return
    case 'unreadable':
      live.unreadable = !live.unreadable
      return
    case 'validation_required':
      live.validationRequired = !live.validationRequired
      return
    case 'restore':
      Object.assign(live, INITIAL_LIVE)
      return
  }
}

/** Who made the current call, for the expected channel and client of its entries. */
type CallContext =
  | { op: 'request'; client: ClientIdentity; jobId: string }
  | { op: 'approve'; channel: Channel; client: ClientIdentity | null }
  | { op: 'reject' }
  | { op: 'jobCancel'; client: ClientIdentity }
  | { op: 'system' }
  | { op: 'none' }

type World = {
  backend: AgentBackend
  raw: Storage
  log: Transition[]
  approvals: ApprovalService
  jobs: AgentJobService
  prod: Environment
  deploymentIds: string[]
  live: Map<string, Live>
  runner: { outcome: RunnerOutcome; reached: (() => void) | null }
  /** Approval ids in creation order. */
  ids: string[]
  jobCount: number
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

async function openWorld(name: AgentBackendName): Promise<World> {
  const backend = openAgentBackend(name)
  const raw = backend.storage
  const clock = backend.clock
  const env = (label: string, orgType: Environment['orgType']) =>
    raw.environments.create({
      username: `admin@${label.toLowerCase()}.example`,
      alias: null,
      label,
      orgType,
      instanceUrl: null,
      mode: 'sample',
    })
  const prod = await env(TARGET_LABEL, 'production')
  const dev = await env('Dev', 'sandbox')
  const deploymentIds: string[] = []
  const live = new Map<string, Live>()
  for (let i = 0; i < DEPLOYMENTS; i++) {
    const d = await raw.deployments.create({
      mode: 'sample',
      name: `Release ${i + 1}`,
      sourceEnvId: dev.id,
      targetEnvId: prod.id,
      sourceUsername: dev.username,
      targetUsername: prod.username,
      sourceLabel: dev.label,
      targetLabel: prod.label,
      targetOrgType: 'production',
      selectionHash: INITIAL_LIVE.selectionHash,
    })
    await raw.deployments.queue(d.id)
    deploymentIds.push(d.id)
    live.set(d.id, { ...INITIAL_LIVE })
  }

  const log: Transition[] = []
  const storage = recordingStorage(raw, log)
  const runnerState: World['runner'] = { outcome: 'started', reached: null }

  const capture: BindingCapture = {
    captureBinding: async (id): Promise<CaptureBindingResult> => {
      const deployment = await raw.deployments.get(id)
      const l = live.get(id)
      if (!deployment || !l) return { ok: false, reason: 'not_found', what: 'deployment' }
      if (l.unreadable) return { ok: false, reason: 'project_unavailable' }
      if (l.validationRequired) {
        return {
          ok: false,
          reason: 'validation_required',
          live: { deploymentId: id, selectionHash: l.selectionHash, targetEnvironmentId: prod.id, targetLabel: TARGET_LABEL },
        }
      }
      return {
        ok: true,
        binding: {
          deploymentId: id,
          selectionHash: l.selectionHash,
          validationId: l.validationId,
          targetEnvironmentId: prod.id,
          targetLabel: TARGET_LABEL,
          testLevel: l.testLevel,
        },
      }
    },
  }

  const runner: ApprovalRunner = {
    startDeployment: async (id): Promise<StartResult> => {
      switch (runnerState.outcome) {
        case 'started': {
          await raw.deployments.markRunning(id, clock.iso())
          return { ok: true, deployment: (await raw.deployments.get(id))!, plan: 'deploy' }
        }
        case 'refused':
          return { ok: false, reason: 'target_busy', message: 'Another deployment is running on Prod.' } as StartResult
        case 'thrown':
          throw new Error('the deploy could not be started')
        case 'hung':
          // A crash between `approved` and the start: the call never returns.
          runnerState.reached?.()
          return new Promise<StartResult>(() => {})
      }
    },
    confirmPromotion: async () => {
      throw new Error('no promotions in this property')
    },
    failRun: async () => {
      throw new Error('no promotions in this property')
    },
  }

  const approvals = createApprovalService({ storage: () => storage, now: () => clock.ms(), capture, runner })
  const jobs = createAgentJobService({
    storage: () => storage,
    mode: () => 'sample',
    now: () => clock.ms(),
    ownerId: 'owner-1',
    newId: () => 'job_unused00000',
    stderr: () => undefined,
    cancelDeployment: async () =>
      ({ ok: false, reason: 'wrong_status', status: 'queued', message: 'Only running deployments can be canceled.' }) as CancelResult,
    cancelPromotion: async () => {
      throw new Error('no promotions in this property')
    },
  })

  return {
    backend,
    raw,
    log,
    approvals,
    jobs,
    prod,
    deploymentIds,
    live,
    runner: runnerState,
    ids: [],
    jobCount: 0,
  }
}

const pick = (w: World, ref: number): string =>
  w.ids.length === 0 ? 'AP9999' : w.ids[w.ids.length - 1 - (ref % w.ids.length)]

/** Runs one call and returns who made it. */
async function perform(w: World, op: Op): Promise<CallContext> {
  const clock = w.backend.clock
  switch (op.kind) {
    case 'request': {
      const deploymentId = w.deploymentIds[op.dep]
      const jobId = `job_${String(++w.jobCount).padStart(12, '0')}`
      const who = CLIENTS[op.client]
      const result = await w.approvals.request({ kind: 'deployment', deploymentId, client: who, agentJobId: jobId })
      if (result.ok && result.created) {
        w.ids.push(result.request.id)
        // The job waiting for this approval, as `deploy_to_environment` would leave it.
        await w.raw.agentJobs.create(
          jobInput({
            id: jobId,
            kind: 'deployment',
            mode: 'sample',
            phase: 'tracking',
            deploymentId,
            approvalId: result.request.id,
            clientName: who.name,
            clientVersion: who.version,
            sessionId: SESSION_ID,
            heartbeatAt: clock.ms(),
            createdAt: clock.iso(),
          }),
        )
      }
      return { op: 'request', client: who, jobId }
    }
    case 'get':
      await w.approvals.get(pick(w, op.ref))
      return { op: 'system' }
    case 'list':
      await w.approvals.list(
        op.filter === 'all'
          ? {}
          : op.filter === 'pending'
            ? { status: ['pending'] }
            : { deploymentId: w.deploymentIds[op.dep] },
      )
      return { op: 'system' }
    case 'approve': {
      const who = op.channel === 'mcp-elicitation' ? CLIENTS[op.client] : null
      const reached = deferred()
      w.runner.reached = reached.resolve
      const call = w.approvals.approve(
        pick(w, op.ref),
        op.label ?? TARGET_LABEL,
        who ? { kind: 'mcp-elicitation', client: who } : { kind: 'ui' },
      )
      // A hung runner leaves the request `approved`; the call never settles.
      await Promise.race([call, reached.promise])
      w.runner.reached = null
      return { op: 'approve', channel: op.channel, client: who }
    }
    case 'reject':
      await w.approvals.reject(pick(w, op.ref))
      return { op: 'reject' }
    case 'expireDue':
      await w.approvals.expireDue()
      return { op: 'system' }
    case 'recheck':
      await w.approvals.recheckForDeployment(w.deploymentIds[op.dep])
      return { op: 'system' }
    case 'advance':
      clock.advance(op.ms)
      return { op: 'none' }
    case 'binding':
      changeLive(w.live.get(w.deploymentIds[op.dep])!, op.change)
      return { op: 'none' }
    case 'runner':
      w.runner.outcome = op.outcome
      return { op: 'none' }
    case 'jobCancel': {
      const who = CLIENTS[op.client]
      const id = pick(w, op.ref)
      const stored = await w.raw.approvals.get(id)
      await w.jobs.cancel(stored?.agentJobId ?? 'job_missing00000', {
        session: { id: SESSION_ID, transport: 'stdio', client: who },
      })
      return { op: 'jobCancel', client: who }
    }
    case 'markRunning':
      await w.raw.deployments.markRunning(w.deploymentIds[op.dep], clock.iso())
      return { op: 'none' }
  }
}

// --- Expected entries ------------------------------------------------------------

type EntryView = Pick<
  AuditEntry,
  | 'kind'
  | 'at'
  | 'approvalId'
  | 'approvalEvent'
  | 'channel'
  | 'outcome'
  | 'transport'
  | 'sessionId'
  | 'clientName'
  | 'clientVersion'
  | 'toolName'
  | 'deploymentId'
  | 'environmentIds'
  | 'projectId'
  | 'promotionId'
  | 'jobId'
>

function view(entry: AuditEntry): EntryView {
  return {
    kind: entry.kind,
    at: entry.at,
    approvalId: entry.approvalId,
    approvalEvent: entry.approvalEvent,
    channel: entry.channel,
    outcome: entry.outcome,
    transport: entry.transport,
    sessionId: entry.sessionId,
    clientName: entry.clientName,
    clientVersion: entry.clientVersion,
    toolName: entry.toolName,
    deploymentId: entry.deploymentId,
    environmentIds: entry.environmentIds,
    projectId: entry.projectId,
    promotionId: entry.promotionId,
    jobId: entry.jobId,
  }
}

/** The entry a transition must have written, given who made the call; a string names an impossible case. */
function expectedEntry(t: Transition, ctx: CallContext, request: ApprovalRequest, at: string): EntryView | string {
  const event = t.to
  if (event === 'pending' || event === 'consumed') return `no entry is expected for ${event}`
  const base: EntryView = {
    kind: 'approval',
    at,
    approvalId: t.approvalId,
    approvalEvent: event,
    channel: 'system',
    outcome: 'ok',
    transport: null,
    sessionId: null,
    clientName: null,
    clientVersion: null,
    toolName: null,
    deploymentId: request.binding.deploymentId,
    environmentIds: [request.binding.targetEnvironmentId],
    projectId: null,
    promotionId: null,
    jobId: request.agentJobId,
  }
  const withClient = (c: ClientIdentity | null) => ({ clientName: c?.name ?? null, clientVersion: c?.version ?? null })
  switch (event) {
    case 'created':
      if (ctx.op !== 'request') return `created during ${ctx.op}`
      return { ...base, channel: 'agent', ...withClient(ctx.client), jobId: ctx.jobId }
    case 'expired':
    case 'invalidated':
      return ctx.op === 'none' ? `${event} during a call that is not a service call` : base
    case 'approved':
      if (ctx.op !== 'approve') return `approved during ${ctx.op}`
      return { ...base, channel: ctx.channel, ...withClient(ctx.client) }
    case 'failed_to_start':
      if (ctx.op === 'approve') return { ...base, channel: ctx.channel, ...withClient(ctx.client) }
      return ctx.op === 'system' ? base : `failed_to_start during ${ctx.op}`
    case 'rejected':
      return ctx.op === 'reject' ? { ...base, channel: 'ui' } : `rejected during ${ctx.op}`
    case 'canceled':
      if (ctx.op === 'jobCancel') {
        return { ...base, channel: 'agent', transport: 'stdio', sessionId: SESSION_ID, ...withClient(ctx.client) }
      }
      return ctx.op === 'system' ? base : `canceled during ${ctx.op}`
  }
}

async function approvalEntries(storage: Storage): Promise<AuditEntry[]> {
  const all: AuditEntry[] = []
  let cursor: string | undefined
  for (;;) {
    const page = await storage.agentAudit.list({ kind: 'approval', limit: 100, cursor })
    all.push(...page.items)
    if (page.nextCursor === null) break
    cursor = page.nextCursor
  }
  // The list is newest first.
  return all.sort((a, b) => a.id - b.id)
}

async function statuses(storage: Storage): Promise<Map<string, ApprovalStatus>> {
  return new Map((await storage.approvals.list()).map((r) => [r.id, r.status]))
}

// --- Property ----------------------------------------------------------------------

const EVENTS = ['created', 'approved', 'rejected', 'expired', 'invalidated', 'failed_to_start', 'canceled'] as const

describe.each(AGENT_BACKEND_NAMES)('Property 44: approval lifecycle entries (%s)', (name) => {
  it('writes exactly one entry per status change, with its channel and related ids, and none otherwise', async () => {
    const seen = {
      events: Object.fromEntries(EVENTS.map((e) => [e, 0])) as Record<(typeof EVENTS)[number], number>,
      consumed: 0,
      unchangedServiceCalls: 0,
      agentCancels: 0,
      systemFailed: 0,
      elicitation: 0,
    }
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<RunnerOutcome>('started', 'refused', 'thrown', 'hung'),
        opsArb,
        async (initialRunner, ops) => {
          const w = await openWorld(name)
          w.runner.outcome = initialRunner
          try {
            let before = await statuses(w.raw)
            let previous: AuditEntry[] = []
            for (const op of ops) {
              const from = w.log.length
              const ctx = await perform(w, op)
              const transitions = w.log.slice(from)
              const after = await statuses(w.raw)

              // The recorded transitions are state-machine edges that explain every stored change.
              const replay = new Map(before)
              for (const t of transitions) {
                if (t.to === 'created') {
                  expect(replay.has(t.approvalId)).toBe(false)
                  replay.set(t.approvalId, 'pending')
                } else {
                  const prev = replay.get(t.approvalId)
                  expect(prev, `${t.approvalId} changed before it existed`).toBeDefined()
                  expect(canTransitionApproval(prev!, t.to), `${prev} -> ${t.to}`).toBe(true)
                  replay.set(t.approvalId, t.to)
                }
              }
              expect(after).toEqual(replay)

              // Entries: the old ones are untouched; the new ones are the transitions, in order.
              const entries = await approvalEntries(w.raw)
              expect(entries.slice(0, previous.length)).toEqual(previous)
              const fresh = entries.slice(previous.length).map(view)
              const at = w.backend.clock.iso()
              const expected: (EntryView | string)[] = []
              for (const t of transitions) {
                if (t.to === 'consumed') continue
                const request = (await w.raw.approvals.get(t.approvalId))!
                expected.push(expectedEntry(t, ctx, request, at))
              }
              expect(fresh).toEqual(expected)

              for (const t of transitions) {
                if (t.to === 'consumed') seen.consumed++
                else if (t.to !== 'pending') seen.events[t.to]++
                if (t.to === 'canceled' && ctx.op === 'jobCancel') seen.agentCancels++
                if (t.to === 'failed_to_start' && ctx.op === 'system') seen.systemFailed++
                if (t.to === 'approved' && ctx.op === 'approve' && ctx.channel === 'mcp-elicitation') seen.elicitation++
              }
              if (transitions.length === 0 && ctx.op !== 'none') seen.unchangedServiceCalls++

              before = after
              previous = entries
            }
          } finally {
            w.backend.dispose()
          }
        },
      ),
      { numRuns: 200 },
    )
    // Every kind of entry was reached, so the property is not vacuous.
    for (const event of EVENTS) expect(seen.events[event], event).toBeGreaterThan(0)
    expect(seen.consumed).toBeGreaterThan(0)
    expect(seen.unchangedServiceCalls).toBeGreaterThan(0)
    expect(seen.agentCancels).toBeGreaterThan(0)
    expect(seen.systemFailed).toBeGreaterThan(0)
    expect(seen.elicitation).toBeGreaterThan(0)
  }, 600_000)
})
