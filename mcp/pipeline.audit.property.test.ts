// Property 42: Every tool call is recorded exactly once.
// **Validates: Requirements 23.1**
//
// Random fake tools (read, mutating, meta; some needing Git; handlers that
// succeed, fail, throw, or return an oversize result) are driven by random
// step sequences: single calls, concurrent batches (which exhaust the
// concurrency limit and race on idempotency keys), and changes to
// Agent_Access, the Environment's level, and Git availability between calls.
// Arguments are drawn to hit every refusal: unknown fields, wrong types,
// unknown and hidden labels, repeated idempotency keys with the same and
// other arguments, and arguments far above 4 KB.
//
// After each step, the agent_audit rows appended during it are compared with
// the calls it made: exactly one new row per dispatch call, kind `tool`, with
// the call's tool name, session id, transport, and Client_Identity; the
// outcome the call actually had (`ok`/`error` when the handler ran, `denied`
// for a refusal, `replayed` for a stored result); the result's Error_Code when
// it failed; and arguments stored as valid JSON of at most 4096 bytes.
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { MemoryStorage } from '@/lib/storage/memory'
import type { AgentAccessLevel, ToolCategory } from './access/levels'
import { AUDIT_ARGUMENTS_MAX_BYTES, type AuditEntry, type AuditOutcome } from './audit'
import { createIdempotencyGate } from './idempotency'
import { createSessionLimiter } from './rate-limit'
import type { McpServices } from './services'
import { type DispatchDeps, dispatch, type SessionContext, type ToolCallResult } from './pipeline'
import { type AnyToolDefinition, defineTool, type ElicitationPort, type HandlerResult } from './tool'

// --- Model -----------------------------------------------------------------------

type Behavior = 'ok' | 'fail' | 'throw' | 'oversize'
type ToolSpec = { kind: 'read' | 'mutating' | 'meta'; category: ToolCategory; needsGit: boolean; behavior: Behavior }
type ClientSpec = { name: string; version: string } | null
type SessionSpec = { transport: 'stdio' | 'http'; client: ClientSpec }
type CallSpec = { session: number; tool: number; args: Record<string, unknown> }
type Step =
  | { kind: 'call'; call: CallSpec }
  | { kind: 'batch'; calls: CallSpec[] }
  | { kind: 'repeat' }
  | { kind: 'enabled'; on: boolean }
  | { kind: 'level'; level: AgentAccessLevel }
  | { kind: 'git'; available: boolean }
type Scenario = { tools: ToolSpec[]; sessions: SessionSpec[]; enabled: boolean; level: AgentAccessLevel; steps: Step[] }

const readOnlyHints = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
const mutatingHints = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
const noElicit: ElicitationPort = { supported: false, request: () => Promise.reject(new Error('no elicitation')) }

/** Error codes only a running handler produces here: everything else is a refusal. */
const HANDLER_CODES = new Set(['internal_error', 'result_too_large'])

// --- Generators --------------------------------------------------------------------

const behaviorArb = fc.constantFrom<Behavior>('ok', 'ok', 'ok', 'fail', 'throw', 'oversize')
const toolArb: fc.Arbitrary<ToolSpec> = fc.oneof(
  fc.record({ kind: fc.constant('read' as const), category: fc.constant<ToolCategory>('read'), needsGit: fc.boolean(), behavior: behaviorArb }),
  fc.record({
    kind: fc.constant('mutating' as const),
    category: fc.constantFrom<ToolCategory>('write-local', 'write-remote', 'org-nonprod-write'),
    needsGit: fc.boolean(),
    behavior: behaviorArb,
  }),
  fc.record({ kind: fc.constant('meta' as const), category: fc.constant<ToolCategory>('meta'), needsGit: fc.constant(false), behavior: behaviorArb }),
)
const clientArb: fc.Arbitrary<ClientSpec> = fc.option(
  fc.record({ name: fc.constantFrom('claude-code', 'cursor', 'kiro', 'x'), version: fc.constantFrom('1.0.0', '2.3', '') }),
  { nil: null },
)
const sessionArb: fc.Arbitrary<SessionSpec> = fc.record({ transport: fc.constantFrom('stdio' as const, 'http' as const), client: clientArb })
const levelArb = fc.constantFrom<AgentAccessLevel>('off', 'read-only', 'non-production', 'full-with-approval')

/**
 * A note of about 5.4 KB, so stored arguments must be cut to 4 KB. Spaced
 * words: redaction is quadratic on one long unbroken run of letters (the
 * URL userinfo pattern), which would make each call take hundreds of ms.
 */
const LONG_NOTE = 'abc def ghi '.repeat(450)

const argsArb: fc.Arbitrary<Record<string, unknown>> = fc
  .record(
    {
      env: fc.constantFrom('Dev', 'Hidden', 'Nowhere'),
      note: fc.constantFrom('', 'short note', LONG_NOTE),
      // A small pool, so keys repeat with the same and with other arguments.
      idempotencyKey: fc.constantFrom('key-a', 'key-b', 'key-c'),
    },
    { requiredKeys: [] },
  )
  .chain((args) =>
    fc.oneof(
      { weight: 5, arbitrary: fc.constant(args) },
      { weight: 1, arbitrary: fc.constant({ ...args, bogus: 1 }) },
      { weight: 1, arbitrary: fc.constant({ ...args, env: 42 }) },
      { weight: 1, arbitrary: fc.constant({ ...args, extra: Array.from({ length: 400 }, (_, i) => `item-${i}`) }) },
    ),
  )

function scenarioArb(): fc.Arbitrary<Scenario> {
  return fc
    .record({
      tools: fc.array(toolArb, { minLength: 1, maxLength: 5 }),
      sessions: fc.array(sessionArb, { minLength: 1, maxLength: 3 }),
      // Mostly on and permissive, so calls get past the gates often enough to reach the handler.
      enabled: fc.oneof({ weight: 4, arbitrary: fc.constant(true) }, { weight: 1, arbitrary: fc.constant(false) }),
      level: fc.oneof({ weight: 3, arbitrary: fc.constant<AgentAccessLevel>('full-with-approval') }, { weight: 2, arbitrary: levelArb }),
    })
    .chain((base) => {
      const callArb: fc.Arbitrary<CallSpec> = fc.record({
        session: fc.nat({ max: base.sessions.length - 1 }),
        tool: fc.nat({ max: base.tools.length - 1 }),
        args: argsArb,
      })
      const stepArb: fc.Arbitrary<Step> = fc.oneof(
        { weight: 6, arbitrary: callArb.map((call) => ({ kind: 'call' as const, call })) },
        // The previous call again, with the same arguments: a replay when the first one succeeded.
        { weight: 2, arbitrary: fc.constant({ kind: 'repeat' as const }) },
        // A valid keyed call, so the following `repeat` has something to replay.
        {
          weight: 2,
          arbitrary: fc
            .record({
              session: fc.nat({ max: base.sessions.length - 1 }),
              tool: fc.nat({ max: base.tools.length - 1 }),
              args: fc.record({ env: fc.constant('Dev'), idempotencyKey: fc.constantFrom('key-a', 'key-b', 'key-c') }),
            })
            .map((call) => ({ kind: 'call' as const, call })),
        },
        { weight: 2, arbitrary: fc.array(callArb, { minLength: 2, maxLength: 7 }).map((calls) => ({ kind: 'batch' as const, calls })) },
        // A burst of one call on one session, past the four concurrent calls a session may make.
        {
          weight: 1,
          arbitrary: fc
            .tuple(callArb, fc.integer({ min: 5, max: 8 }))
            .map(([call, n]) => ({ kind: 'batch' as const, calls: Array.from({ length: n }, () => call) })),
        },
        { weight: 1, arbitrary: fc.boolean().map((on) => ({ kind: 'enabled' as const, on })) },
        { weight: 1, arbitrary: levelArb.map((level) => ({ kind: 'level' as const, level })) },
        { weight: 1, arbitrary: fc.boolean().map((available) => ({ kind: 'git' as const, available })) },
      )
      return fc.array(stepArb, { minLength: 1, maxLength: 12 }).map((steps) => ({ ...base, steps }))
    })
}

// --- Harness -------------------------------------------------------------------------

type Harness = {
  storage: MemoryStorage
  tools: AnyToolDefinition[]
  sessions: SessionContext[]
  deps: DispatchDeps
  devId: string
  /** Handler invocations so far. */
  handlerRuns: () => number
  setGit: (available: boolean) => void
  /** Holds every handler until `open` is called, so a batch runs concurrently. */
  hold: () => { open: () => void }
}

const ok = (value: Record<string, unknown>): HandlerResult<Record<string, unknown>> => ({ ok: true, value })

async function buildHarness(scenario: Scenario): Promise<Harness> {
  const storage = new MemoryStorage()
  await storage.agentSettings.set({ enabled: scenario.enabled })
  const dev = await storage.environments.create({ username: 'dev@x', alias: null, label: 'Dev', orgType: 'sandbox', instanceUrl: null, mode: 'sample' })
  await storage.accessLevels.set('environment', dev.id, scenario.level)
  const hidden = await storage.environments.create({ username: 'hidden@x', alias: null, label: 'Hidden', orgType: 'sandbox', instanceUrl: null, mode: 'sample' })
  await storage.accessLevels.set('environment', hidden.id, 'off')

  // Virtual time: advanced only by the idempotency gate's in-flight polling.
  let clock = Date.parse('2026-01-01T00:00:00Z')
  const now = () => clock
  let runs = 0
  let gate: Promise<void> = Promise.resolve()
  let git = true

  const tools = scenario.tools.map((spec, index) => {
    const handler = async (): Promise<HandlerResult<Record<string, unknown>>> => {
      runs += 1
      const count = runs
      await gate
      switch (spec.behavior) {
        case 'ok':
          return ok({ count })
        case 'fail':
          return { ok: false, failure: { from: 'thrown', error: new Error('handler failed') } }
        case 'throw':
          throw new Error('handler exploded')
        case 'oversize':
          // 20,000 numbers: nothing to shorten and not a page, so the cap refuses it.
          return ok({ count, more: Array.from({ length: 20_000 }, (_, i) => i) })
      }
    }
    return defineTool({
      name: spec.kind === 'meta' ? 'get_workflow_guide' : `run_fake_${index}`,
      title: `Fake tool ${index}`,
      description: spec.kind === 'mutating' ? 'Changes a fake record. Never starts an Approval_Request.' : 'Changes nothing.',
      group: spec.kind === 'meta' ? 'meta' : 'environment',
      category: spec.category,
      needs: spec.needsGit ? ['git'] : [],
      input: z.object({ env: z.string().optional(), note: z.string().optional() }),
      output: z.object({ count: z.number(), more: z.array(z.number()).optional() }),
      annotations: spec.kind === 'mutating' ? mutatingHints : readOnlyHints,
      targets: (input) => (typeof input.env === 'string' ? [{ scope: 'environment', label: input.env }] : []),
      summarize: (out) => `Fake ${out.count}.`,
      handler: handler as AnyToolDefinition['handler'],
    })
  })

  const sessions: SessionContext[] = scenario.sessions.map((spec, index) => ({
    id: `session-${index}`,
    transport: spec.transport,
    client: spec.client,
    capabilities: undefined,
    limiter: createSessionLimiter({ now }),
    elicit: noElicit,
  }))

  const deps: DispatchDeps = {
    storage: () => storage,
    mode: () => 'sample',
    now,
    services: () => ({ storage }) as unknown as McpServices,
    serviceAvailable: (area) => area !== 'git' || git,
    settingsAddress: () => 'http://127.0.0.1:3000/settings/agent',
    outputCheck: 'throw',
    stderr: () => {},
    idempotency: createIdempotencyGate({
      storage,
      now,
      // A short in-flight wait in virtual time, so a duplicate key either replays or times out quickly.
      waitMs: 1_000,
      // A macrotask, so a held batch can be released while a duplicate key waits.
      sleep: (ms) => new Promise<void>((resolve) => setTimeout(() => ((clock += ms), resolve()), 0)),
    }),
  }

  return {
    storage,
    tools,
    sessions,
    deps,
    devId: dev.id,
    handlerRuns: () => runs,
    setGit: (available) => {
      git = available
    },
    hold: () => {
      let open!: () => void
      gate = new Promise<void>((resolve) => (open = resolve))
      return {
        open: () => {
          open()
          gate = Promise.resolve()
        },
      }
    },
  }
}

/** Every agent_audit row, oldest first. */
async function allRows(storage: MemoryStorage): Promise<AuditEntry[]> {
  const rows: AuditEntry[] = []
  let cursor: string | undefined
  for (;;) {
    const page = await storage.agentAudit.list({ limit: 100, ...(cursor ? { cursor } : {}) })
    rows.push(...page.items)
    if (!page.nextCursor) break
    cursor = page.nextCursor
  }
  return rows.sort((a, b) => a.id - b.id)
}

type Expected = { toolName: string; sessionId: string; transport: string; clientName: string | null; clientVersion: string | null; outcome: AuditOutcome; errorCode: string | null }

function expectedRow(h: Harness, call: CallSpec, result: ToolCallResult, outcome: AuditOutcome): Expected {
  const session = h.sessions[call.session]
  return {
    toolName: h.tools[call.tool].name,
    sessionId: session.id,
    transport: session.transport,
    clientName: session.client?.name ?? null,
    clientVersion: session.client?.version ?? null,
    outcome,
    errorCode: result.isError ? String(result.structuredContent.errorCode) : null,
  }
}

/** The outcome a result had, from its error code: handler codes are `error`, others `denied`. */
function outcomeFromResult(result: ToolCallResult, seenCounts: Set<number>): AuditOutcome {
  if (result.isError) return HANDLER_CODES.has(String(result.structuredContent.errorCode)) ? 'error' : 'denied'
  // A replay returns the stored structuredContent, whose count an earlier run produced.
  const count = result.structuredContent.count as number
  if (seenCounts.has(count)) return 'replayed'
  seenCounts.add(count)
  return 'ok'
}

function project(row: AuditEntry): Expected {
  return {
    toolName: row.toolName!,
    sessionId: row.sessionId!,
    transport: row.transport!,
    clientName: row.clientName,
    clientVersion: row.clientVersion,
    outcome: row.outcome,
    errorCode: row.errorCode,
  }
}

const key = (e: Expected) => JSON.stringify(e)

/** Outcomes and error codes seen across all runs, to confirm the generators reach every path. */
const seen = new Set<string>()

function checkStored(row: AuditEntry): void {
  seen.add(row.outcome)
  if (row.errorCode) seen.add(row.errorCode)
  expect(row.kind).toBe('tool')
  expect(Buffer.byteLength(row.argumentsJson, 'utf8')).toBeLessThanOrEqual(AUDIT_ARGUMENTS_MAX_BYTES)
  expect(() => JSON.parse(row.argumentsJson)).not.toThrow()
}

/**
 * A scenario that always takes the `replayed` path: a successful keyed mutating call,
 * then the same call again. It runs before the random scenarios, so the path check
 * below does not depend on the random draw reaching a replay.
 */
const REPLAY_EXAMPLE: Scenario = {
  tools: [{ kind: 'mutating', category: 'write-local', needsGit: false, behavior: 'ok' }],
  sessions: [{ transport: 'stdio', client: null }],
  enabled: true,
  level: 'full-with-approval',
  steps: [{ kind: 'call', call: { session: 0, tool: 0, args: { env: 'Dev', idempotencyKey: 'key-a' } } }, { kind: 'repeat' }],
}

// --- Property ------------------------------------------------------------------------

describe('Property 42: every tool call is recorded exactly once', () => {
  it('appends one matching agent_audit row per dispatch call, on every path', async () => {
    await fc.assert(
      fc.asyncProperty(scenarioArb(), async (scenario) => {
        const h = await buildHarness(scenario)
        const seenCounts = new Set<number>()
        let totalCalls = 0
        let last: CallSpec | null = null

        for (const original of scenario.steps) {
          const step: Step = original.kind === 'repeat' && last ? { kind: 'call', call: last } : original
          if (step.kind === 'repeat') continue
          if (step.kind === 'call') last = step.call
          const before = (await allRows(h.storage)).length
          switch (step.kind) {
            case 'enabled':
              await h.storage.agentSettings.set({ enabled: step.on })
              break
            case 'level':
              await h.storage.accessLevels.set('environment', h.devId, step.level)
              break
            case 'git':
              h.setGit(step.available)
              break
            case 'call': {
              const runsBefore = h.handlerRuns()
              const result = await dispatch(h.tools[step.call.tool], step.call.args, { session: h.sessions[step.call.session] }, h.deps)
              totalCalls += 1
              const ran = h.handlerRuns() > runsBefore
              const outcome: AuditOutcome = ran ? (result.isError ? 'error' : 'ok') : result.isError ? 'denied' : 'replayed'
              if (!result.isError && ran) seenCounts.add(result.structuredContent.count as number)

              const rows = (await allRows(h.storage)).slice(before)
              expect(rows).toHaveLength(1)
              checkStored(rows[0])
              expect(project(rows[0])).toEqual(expectedRow(h, step.call, result, outcome))
              break
            }
            case 'batch': {
              const runsBefore = h.handlerRuns()
              const held = h.hold()
              const pending = step.calls.map((call) => dispatch(h.tools[call.tool], call.args, { session: h.sessions[call.session] }, h.deps))
              await new Promise((resolve) => setTimeout(resolve, 1))
              held.open()
              const results = await Promise.all(pending)
              totalCalls += step.calls.length
              const handlerRuns = h.handlerRuns() - runsBefore

              const rows = (await allRows(h.storage)).slice(before)
              expect(rows).toHaveLength(step.calls.length)
              rows.forEach(checkStored)
              const expected = step.calls.map((call, i) => expectedRow(h, call, results[i], outcomeFromResult(results[i], seenCounts)))
              expect(rows.map(project).map(key).sort()).toEqual(expected.map(key).sort())
              // Rows saying the handler ran match the handler invocations.
              expect(rows.filter((r) => r.outcome === 'ok' || r.outcome === 'error')).toHaveLength(handlerRuns)
              break
            }
          }
          if (step.kind === 'enabled' || step.kind === 'level' || step.kind === 'git') {
            expect(await allRows(h.storage)).toHaveLength(before)
          }
        }

        expect(await allRows(h.storage)).toHaveLength(totalCalls)
      }),
      { numRuns: 200, examples: [[REPLAY_EXAMPLE]] },
    )

    for (const path of [
      'ok',
      'error',
      'denied',
      'replayed',
      'agent_access_off',
      'invalid_input',
      'not_found',
      'not_available',
      'permission_denied',
      'rate_limited',
      'idempotency_conflict',
      'internal_error',
      'result_too_large',
    ]) {
      expect(seen, `no call took the "${path}" path`).toContain(path)
    }
  }, 120_000)
})
