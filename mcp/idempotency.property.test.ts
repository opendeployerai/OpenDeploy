// Feature: mcp-server, Property 34: A repeated call with the same key runs once, and a reused key with other arguments conflicts
// **Validates: Requirements 18.2, 18.3, 18.5**
//
// Random sequences of gated calls (keys from a small pool, arguments from a
// small pool that includes the same arguments with reordered keys, success,
// failure, and throwing executions), callers that die mid-call, and clock
// advances (past 120 s and past 24 h) run against MemoryStorage, SqliteStorage,
// and two SqliteStorage connections to one file. A reference model of the key
// rows predicts every outcome: a new or expired key runs the handler, a
// repeat with an equal fingerprint replays the stored result, another
// fingerprint conflicts without running, and a failure releases the key.
// A second property fires concurrent calls on one key and checks that the
// handler never runs twice at once and runs to success at most once.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  AGENT_BACKEND_NAMES,
  createContractClock,
  openAgentBackend,
  storedResult,
  type ContractClock,
} from '../lib/storage/agent-contract-harness'
import { SqliteStorage } from '../lib/storage/sqlite'
import type { Storage } from '../lib/storage/types'
import {
  IDEMPOTENCY_IN_FLIGHT_WAIT_MS,
  IDEMPOTENCY_POLL_MS,
  IDEMPOTENCY_STALE_RUNNING_MS,
  IDEMPOTENCY_TTL_MS,
  IDEMPOTENT_CALL_IN_PROGRESS,
  createIdempotencyGate,
  fingerprint,
  type GateExecution,
  type GateOutcome,
  type IdempotencyGate,
  type StoredToolResult,
} from './idempotency'

// --- Pools -------------------------------------------------------------------

const KEYS = ['k-alpha', 'k-beta', 'k-gamma'] as const

/** `group` names the fingerprint class: equal group, equal call (R18.2). */
const CALLS: readonly { tool: string; args: Record<string, unknown>; group: number }[] = [
  { tool: 'deploy', args: { deploymentId: 'd1', testLevel: 'RunLocalTests' }, group: 0 },
  { tool: 'deploy', args: { testLevel: 'RunLocalTests', deploymentId: 'd1', idempotencyKey: 'ignored' }, group: 0 },
  { tool: 'deploy', args: { deploymentId: 'd2', testLevel: 'RunLocalTests' }, group: 1 },
  { tool: 'validate_deployment', args: { deploymentId: 'd1', testLevel: 'RunLocalTests' }, group: 2 },
  { tool: 'select_changes', args: { deploymentId: 'd1', ids: ['a', 'b'] }, group: 3 },
  { tool: 'select_changes', args: { ids: ['a', 'b'], cursor: undefined, deploymentId: 'd1' }, group: 3 },
  { tool: 'select_changes', args: { deploymentId: 'd1', ids: ['b', 'a'] }, group: 4 },
]

type ExecOutcome = 'success' | 'failure' | 'throw'

type Op =
  | { kind: 'call'; key: number; call: number; exec: ExecOutcome }
  /** A caller that began the key and died before finishing. */
  | { kind: 'crash'; key: number; call: number }
  | { kind: 'advance'; ms: number }

const ADVANCES = [1_000, 30_000, IDEMPOTENCY_STALE_RUNNING_MS + 1, 3_600_000, IDEMPOTENCY_TTL_MS + 1] as const

const opArb: fc.Arbitrary<Op> = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.record({
      kind: fc.constant('call' as const),
      key: fc.nat({ max: KEYS.length - 1 }),
      call: fc.nat({ max: CALLS.length - 1 }),
      exec: fc.constantFrom<ExecOutcome>('success', 'success', 'failure', 'throw'),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant('crash' as const),
      key: fc.nat({ max: KEYS.length - 1 }),
      call: fc.nat({ max: CALLS.length - 1 }),
    }),
  },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('advance' as const), ms: fc.constantFrom(...ADVANCES) }) },
)

// --- Backends ------------------------------------------------------------------

type Variant = 'MemoryStorage' | 'SqliteStorage' | 'SqliteStorage x2'

type World = {
  /** Gates over the storage connections; calls alternate between them. */
  gates: IdempotencyGate[]
  storage: Storage
  clock: ContractClock
  dispose(): void
}

function gateFor(storage: Storage, clock: ContractClock): IdempotencyGate {
  return createIdempotencyGate({
    storage,
    now: () => clock.ms(),
    sleep: async (ms) => {
      clock.advance(ms)
      await new Promise<void>((resolve) => setImmediate(resolve))
    },
  })
}

function openWorld(variant: Variant): World {
  if (variant !== 'SqliteStorage x2') {
    const backend = openAgentBackend(variant)
    return {
      gates: [gateFor(backend.storage, backend.clock)],
      storage: backend.storage,
      clock: backend.clock,
      dispose: backend.dispose,
    }
  }
  // Two connections to one database file, as two processes would have.
  const clock = createContractClock()
  const dir = mkdtempSync(join(tmpdir(), 'opendeploy-idem-prop-'))
  const path = join(dir, 'opendeploy.db')
  const a = new SqliteStorage({ path, now: () => clock.now() })
  const b = new SqliteStorage({ path, now: () => clock.now() })
  return {
    gates: [gateFor(a, clock), gateFor(b, clock)],
    storage: a,
    clock,
    dispose: () => {
      a.close()
      b.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

const VARIANTS: readonly Variant[] = [...AGENT_BACKEND_NAMES, 'SqliteStorage x2']

// --- Model ---------------------------------------------------------------------

type ModelRow = { group: number; state: 'running' | 'done'; result: StoredToolResult | null; createdAt: number }

type Expected =
  | { kind: 'executed'; at: number }
  | { kind: 'replayed'; result: StoredToolResult }
  | { kind: 'conflict' }
  | { kind: 'in_progress' }

/** What `begin` answers for a row at time `t` (the design's algorithm). */
function beginState(row: ModelRow | undefined, group: number, t: number): 'new' | 'replay' | 'conflict' | 'in_flight' {
  if (!row) return 'new'
  const age = t - row.createdAt
  if (age > IDEMPOTENCY_TTL_MS) return 'new'
  if (row.group !== group) return 'conflict'
  if (row.state === 'done' && row.result) return 'replay'
  if (age > IDEMPOTENCY_STALE_RUNNING_MS) return 'new'
  return 'in_flight'
}

/** The gate's outcome for a call starting at `t0`, polling an in-flight row every 250 ms for 45 s. */
function predictCall(row: ModelRow | undefined, group: number, t0: number): Expected {
  const deadline = t0 + IDEMPOTENCY_IN_FLIGHT_WAIT_MS
  let t = t0
  for (;;) {
    const state = beginState(row, group, t)
    if (state === 'new') return { kind: 'executed', at: t }
    if (state === 'replay') return { kind: 'replayed', result: row!.result! }
    if (state === 'conflict') return { kind: 'conflict' }
    const remaining = deadline - t
    if (remaining <= 0) return { kind: 'in_progress' }
    t += Math.min(IDEMPOTENCY_POLL_MS, remaining)
  }
}

class ThrownByHandler extends Error {}

function expectRefusal(out: GateOutcome<unknown>, code: string, key: string): void {
  expect(out.kind).toBe('refused')
  if (out.kind !== 'refused') return
  expect(out.error.errorCode).toBe(code)
  expect(out.error.message).toContain(key)
}

// --- Property: sequences ---------------------------------------------------------

async function runSequence(variant: Variant, ops: readonly Op[]): Promise<void> {
  const world = openWorld(variant)
  try {
    const model = new Map<string, ModelRow>()
    let produced = 0
    let turn = 0
    for (const op of ops) {
      if (op.kind === 'advance') {
        world.clock.advance(op.ms)
        continue
      }
      const key = KEYS[op.key]
      const { tool, args, group } = CALLS[op.call]

      if (op.kind === 'crash') {
        const t = world.clock.ms()
        const state = await world.storage.idempotency.begin(key, tool, fingerprint(tool, args), world.clock.iso())
        const predicted = beginState(model.get(key), group, t)
        expect(state.state).toBe(predicted)
        if (predicted === 'new') model.set(key, { group, state: 'running', result: null, createdAt: t })
        continue
      }

      const gate = world.gates[turn++ % world.gates.length]
      const expected = predictCall(model.get(key), group, world.clock.ms())
      let runs = 0
      const result = storedResult(`result-${++produced}`, { n: produced, group })
      const execute = async (): Promise<GateExecution<string>> => {
        runs += 1
        if (op.exec === 'throw') throw new ThrownByHandler('handler threw')
        if (op.exec === 'failure') return { outcome: 'failure', value: 'refused-by-handler' }
        return { outcome: 'success', result, value: 'ran' }
      }

      let out: GateOutcome<string> | 'threw'
      try {
        out = await gate.run(tool, args, key, execute)
      } catch (error) {
        expect(error).toBeInstanceOf(ThrownByHandler)
        out = 'threw'
      }

      if (expected.kind === 'executed') {
        expect(runs).toBe(1)
        if (op.exec === 'throw') expect(out).toBe('threw')
        else expect(out).toEqual({ kind: 'executed', value: op.exec === 'success' ? 'ran' : 'refused-by-handler' })
        // A success is stored for replay; a failure or throw releases the key (R18.2).
        if (op.exec === 'success') model.set(key, { group, state: 'done', result, createdAt: expected.at })
        else model.delete(key)
        continue
      }

      // No other outcome runs the handler (R18.2, R18.3).
      expect(runs).toBe(0)
      if (out === 'threw') throw new Error('the gate threw without running the handler')
      if (expected.kind === 'replayed') expect(out).toEqual({ kind: 'replayed', result: expected.result })
      else if (expected.kind === 'conflict') expectRefusal(out, 'idempotency_conflict', key)
      else {
        expectRefusal(out, 'rate_limited', key)
        if (out.kind === 'refused') expect(out.error.details?.reason).toBe(IDEMPOTENT_CALL_IN_PROGRESS)
      }
    }
  } finally {
    world.dispose()
  }
}

// --- Property: concurrent calls ------------------------------------------------------

type ConcurrentCall = { call: number; exec: ExecOutcome; ticks: number }

const concurrentArb = fc.array(
  fc.record({
    call: fc.nat({ max: CALLS.length - 1 }),
    exec: fc.constantFrom<ExecOutcome>('success', 'failure', 'throw'),
    ticks: fc.integer({ min: 0, max: 3 }),
  }),
  { minLength: 2, maxLength: 5 },
)

const tick = () => new Promise<void>((resolve) => setImmediate(resolve))

async function runConcurrent(variant: Variant, calls: readonly ConcurrentCall[]): Promise<void> {
  const world = openWorld(variant)
  try {
    const key = 'k-shared'
    let active = 0
    let maxActive = 0
    /** Index of each call whose handler ran, in the order the handlers started. */
    const started: number[] = []
    const results = calls.map((_, i) => storedResult(`concurrent-${i}`, { i }))

    const settled = await Promise.allSettled(
      calls.map((c, i) => {
        const { tool, args } = CALLS[c.call]
        const execute = async (): Promise<GateExecution<number>> => {
          active += 1
          maxActive = Math.max(maxActive, active)
          started.push(i)
          try {
            for (let n = 0; n < c.ticks; n++) await tick()
            if (c.exec === 'throw') throw new ThrownByHandler('handler threw')
            if (c.exec === 'failure') return { outcome: 'failure', value: i }
            return { outcome: 'success', result: results[i], value: i }
          } finally {
            active -= 1
          }
        }
        return world.gates[i % world.gates.length].run(tool, args, key, execute)
      }),
    )

    // The handler never runs twice at once for one key.
    expect(maxActive).toBeLessThanOrEqual(1)
    const firstGroup = CALLS[calls[0].call].group
    // The first call takes the key, so it always runs.
    expect(started[0]).toBe(0)
    const successes = started.filter((i) => calls[i].exec === 'success')
    // At most one success, and nothing runs after it (R18.2).
    expect(successes.length).toBeLessThanOrEqual(1)
    if (successes.length === 1) expect(started[started.length - 1]).toBe(successes[0])
    const winner = successes[0]

    settled.forEach((s, i) => {
      const group = CALLS[calls[i].call].group
      const ran = started.includes(i)
      if (group !== firstGroup) {
        // Another fingerprint conflicts with the running or stored first call (R18.3).
        expect(ran).toBe(false)
        expect(s.status).toBe('fulfilled')
        if (s.status === 'fulfilled') expectRefusal(s.value, 'idempotency_conflict', key)
        return
      }
      if (ran) {
        if (calls[i].exec === 'throw') expect(s.status).toBe('rejected')
        else expect(s).toEqual({ status: 'fulfilled', value: { kind: 'executed', value: i } })
        return
      }
      // A waiting repeat ends with the stored success, never running itself.
      expect(winner).toBeDefined()
      expect(s).toEqual({ status: 'fulfilled', value: { kind: 'replayed', result: results[winner!] } })
    })

    // Afterwards a repeat of the first call replays the success, or runs if none was stored.
    let after = 0
    const out = await world.gates[0].run(CALLS[calls[0].call].tool, CALLS[calls[0].call].args, key, async () => {
      after += 1
      return { outcome: 'success', result: storedResult('after'), value: -1 }
    })
    if (winner !== undefined) {
      expect(after).toBe(0)
      expect(out).toEqual({ kind: 'replayed', result: results[winner] })
    } else {
      expect(after).toBe(1)
      expect(out).toEqual({ kind: 'executed', value: -1 })
    }
  } finally {
    world.dispose()
  }
}

// --- Suites ----------------------------------------------------------------------

describe('Property 34: idempotent calls', () => {
  for (const variant of VARIANTS) {
    it(`matches the key model over random call sequences on ${variant}`, async () => {
      await fc.assert(
        fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 30 }), (ops) => runSequence(variant, ops)),
        { numRuns: 100 },
      )
    }, 120_000)

    it(`runs concurrent calls with one key at most once to success on ${variant}`, async () => {
      await fc.assert(
        fc.asyncProperty(concurrentArb, (calls) => runConcurrent(variant, calls)),
        { numRuns: 100 },
      )
    }, 120_000)
  }
})
