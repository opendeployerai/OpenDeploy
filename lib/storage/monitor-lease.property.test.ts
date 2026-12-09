// Property-based test for the Monitor_Lease.
// Feature: mcp-server, Property 1: The Monitor_Lease has at most one owner, and
// acquire succeeds exactly when the row is absent, expired, or already mine.
//
// Part 1 runs random acquireOrRenew / release / clock-advance sequences from
// 2 to 4 owner ids against both storage backends and checks every result and
// the stored row against a reference model. Part 2 runs 2 to 3 LeaseKeepers
// sharing one MemoryStorage and one fake clock and checks that at most one of
// them reports isOwner after every step.
//
// **Validates: Requirements 4.3, 4.4, 4.6, 4.7**
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { JobMonitor } from '../deployments/job-monitor'
import { createLeaseKeeper, LEASE_TTL_MS, type LeaseKeeper, type MonitorLeaseRecord } from '../deployments/monitor-lease'
import { AGENT_BACKEND_NAMES, CONTRACT_START_MS, openAgentBackend } from './agent-contract-harness'
import { MemoryStorage } from './memory'

const RUNS = 100

/** Clock steps that hit the expiry boundary often: exactly TTL, one before, one after. */
const advanceArb = fc.oneof(
  fc.constantFrom(0, 1, LEASE_TTL_MS - 1, LEASE_TTL_MS, LEASE_TTL_MS + 1, 5_000),
  fc.integer({ min: 0, max: 2 * LEASE_TTL_MS }),
)

// --- Part 1: storage rule against a model, on both backends ----------------------

type StorageOp =
  | { kind: 'acquire'; owner: number; ownerKind: MonitorLeaseRecord['ownerKind']; pid: number }
  | { kind: 'release'; owner: number }
  | { kind: 'advance'; ms: number }

const scenarioArb = fc.integer({ min: 2, max: 4 }).chain((owners) =>
  fc.record({
    owners: fc.constant(owners),
    ops: fc.array<StorageOp>(
      fc.oneof(
        {
          weight: 4,
          arbitrary: fc.record({
            kind: fc.constant('acquire' as const),
            owner: fc.nat({ max: owners - 1 }),
            ownerKind: fc.constantFrom('web' as const, 'mcp-stdio' as const),
            pid: fc.integer({ min: 1, max: 99_999 }),
          }),
        },
        { weight: 1, arbitrary: fc.record({ kind: fc.constant('release' as const), owner: fc.nat({ max: owners - 1 }) }) },
        { weight: 3, arbitrary: fc.record({ kind: fc.constant('advance' as const), ms: advanceArb }) },
      ),
      { minLength: 1, maxLength: 40 },
    ),
  }),
)

const ownerName = (i: number) => `owner-${i}`

describe('Property 1: Monitor_Lease storage rule', () => {
  for (const backendName of AGENT_BACKEND_NAMES) {
    it(`${backendName}: acquire succeeds exactly when absent, expired, or mine, with one live owner`, async () => {
      await fc.assert(
        fc.asyncProperty(scenarioArb, async ({ owners, ops }) => {
          const backend = openAgentBackend(backendName)
          try {
            const lease = backend.storage.monitorLease
            let now = CONTRACT_START_MS
            let model: MonitorLeaseRecord | null = null
            // What each owner believes: the expiry of its last successful acquire,
            // or null after a refused acquire or its own release.
            const belief: (number | null)[] = Array.from({ length: owners }, () => null)

            for (const op of ops) {
              if (op.kind === 'advance') {
                now += op.ms
              } else if (op.kind === 'release') {
                await lease.release(ownerName(op.owner))
                if (model?.ownerId === ownerName(op.owner)) model = null
                belief[op.owner] = null
              } else {
                const id = ownerName(op.owner)
                const prev = model as MonitorLeaseRecord | null
                const expected = prev === null || prev.expiresAt <= now || prev.ownerId === id
                const got = await lease.acquireOrRenew({
                  ownerId: id,
                  ownerKind: op.ownerKind,
                  pid: op.pid,
                  now,
                  ttlMs: LEASE_TTL_MS,
                })
                expect(got).toBe(expected)
                if (expected) {
                  model = {
                    ownerId: id,
                    ownerKind: op.ownerKind,
                    pid: op.pid,
                    acquiredAt: prev?.ownerId === id ? prev.acquiredAt : now,
                    renewedAt: now,
                    expiresAt: now + LEASE_TTL_MS,
                  }
                  belief[op.owner] = now + LEASE_TTL_MS
                } else {
                  belief[op.owner] = null
                }
              }

              expect(await lease.get()).toEqual(model)
              // At most one owner holds a lease with expires_at > now.
              const live = belief.filter((expiresAt) => expiresAt !== null && expiresAt > now)
              expect(live.length).toBeLessThanOrEqual(1)
              if (live.length === 1) expect(model?.expiresAt).toBe(live[0])
            }
          } finally {
            backend.dispose()
          }
        }),
        { numRuns: RUNS },
      )
    }, 120_000)
  }
})

// --- Part 2: several LeaseKeepers on one storage and one clock -------------------

type KeeperOp =
  | { kind: 'start'; k: number }
  | { kind: 'tick'; k: number }
  | { kind: 'release'; k: number }
  | { kind: 'advance'; ms: number }

const keeperScenarioArb = fc.integer({ min: 2, max: 3 }).chain((count) =>
  fc.record({
    count: fc.constant(count),
    ops: fc.array<KeeperOp>(
      fc.oneof(
        { weight: 2, arbitrary: fc.record({ kind: fc.constant('start' as const), k: fc.nat({ max: count - 1 }) }) },
        // A keeper whose timer is not fired is a stalled process.
        { weight: 4, arbitrary: fc.record({ kind: fc.constant('tick' as const), k: fc.nat({ max: count - 1 }) }) },
        { weight: 1, arbitrary: fc.record({ kind: fc.constant('release' as const), k: fc.nat({ max: count - 1 }) }) },
        { weight: 3, arbitrary: fc.record({ kind: fc.constant('advance' as const), ms: advanceArb }) },
      ),
      { minLength: 1, maxLength: 40 },
    ),
  }),
)

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve))
}

type FakeProcess = { keeper: LeaseKeeper; fire: () => void }

describe('Property 1: LeaseKeepers sharing one storage', () => {
  it('at most one keeper reports isOwner at any time', async () => {
    await fc.assert(
      fc.asyncProperty(keeperScenarioArb, async ({ count, ops }) => {
        const storage = new MemoryStorage()
        let clockMs = CONTRACT_START_MS
        const noopMonitor: JobMonitor = { start() {}, stop() {}, tick: async () => {}, running: true }

        const processes: FakeProcess[] = Array.from({ length: count }, (_, i) => {
          const timers = new Map<number, () => void>()
          let next = 0
          const keeper = createLeaseKeeper({
            ownerKind: i === 0 ? 'web' : 'mcp-stdio',
            ownerId: ownerName(i),
            pid: i + 1,
            storage: () => storage,
            now: () => clockMs,
            setInterval: (cb) => {
              next += 1
              timers.set(next, cb)
              return next
            },
            clearInterval: (h) => void timers.delete(h as number),
            startMonitor: () => noopMonitor,
            stopMonitor: () => {},
            log: () => {},
          })
          return { keeper, fire: () => [...timers.values()].forEach((cb) => cb()) }
        })

        for (const op of ops) {
          if (op.kind === 'advance') clockMs += op.ms
          else if (op.kind === 'start') await processes[op.k].keeper.start()
          else if (op.kind === 'release') await processes[op.k].keeper.release()
          else processes[op.k].fire()
          await flush()

          const owners = processes.filter((p) => p.keeper.isOwner)
          expect(owners.length).toBeLessThanOrEqual(1)
          // A keeper that says it owns the lease matches the stored, unexpired row.
          if (owners.length === 1) {
            const row = await storage.monitorLease.get()
            expect(row?.ownerId).toBe(owners[0].keeper.ownerId)
            expect(row!.expiresAt).toBeGreaterThan(clockMs)
          }
        }
        for (const p of processes) await p.keeper.release()
      }),
      { numRuns: RUNS },
    )
  }, 120_000)
})
