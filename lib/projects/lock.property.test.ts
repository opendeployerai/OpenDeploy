// Property-based test for the database-backed Project_Lock.
// Feature: mcp-server, Property 2: The Project_Lock has at most one holder per
// project, and is free exactly when unheld, released, or expired.
//
// **Validates: Requirements 4.9, 4.10, 4.11**
//
// Two levels, each on MemoryStorage and SqliteStorage:
// - storage.projectLocks driven directly by random holders with acquire,
//   renew, release, and clock advances, against a model of one row per project;
// - several createDatabaseProjectLock instances (one per simulated process)
//   sharing one storage, with a fake clock and fake renewal timers, where an
//   instance can crash (stop renewing without releasing).
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  AGENT_BACKEND_NAMES,
  openAgentBackend,
  type AgentBackend,
  type AgentBackendName,
} from '../storage/agent-contract-harness'
import {
  createDatabaseProjectLock,
  PROJECT_LOCK_RENEW_MS,
  PROJECT_LOCK_TTL_MS,
  type DatabaseProjectLock,
  type ProjectLockHandle,
} from './lock'

const PROJECTS = ['p1', 'p2'] as const
const OPERATIONS = ['git.commit', 'retrieve', 'promotion P0001'] as const
const NUM_RUNS = 100

const projectIdx = fc.nat({ max: PROJECTS.length - 1 })
const operationIdx = fc.nat({ max: OPERATIONS.length - 1 })

/** Clock steps biased towards the 60 s expiry boundary. */
const advanceMs = fc.oneof(
  fc.integer({ min: 0, max: 2_000 }),
  fc.constantFrom(PROJECT_LOCK_TTL_MS - 1, PROJECT_LOCK_TTL_MS, PROJECT_LOCK_TTL_MS + 1, PROJECT_LOCK_RENEW_MS),
  fc.integer({ min: 0, max: 90_000 }),
)

const iso = (ms: number) => new Date(ms).toISOString()

async function withBackend(name: AgentBackendName, fn: (backend: AgentBackend) => Promise<void>): Promise<void> {
  const backend = openAgentBackend(name)
  try {
    await fn(backend)
  } finally {
    backend.dispose()
  }
}

// --- Level 1: storage.projectLocks -------------------------------------------------

type StorageOp =
  | { kind: 'acquire'; p: number; h: number; op: number }
  | { kind: 'renew'; p: number; h: number }
  | { kind: 'release'; p: number; h: number }
  | { kind: 'advance'; ms: number }

const holderIdx = fc.nat({ max: 2 })

const storageOpArb: fc.Arbitrary<StorageOp> = fc.oneof(
  { arbitrary: fc.record({ kind: fc.constant('acquire' as const), p: projectIdx, h: holderIdx, op: operationIdx }), weight: 3 },
  fc.record({ kind: fc.constant('renew' as const), p: projectIdx, h: holderIdx }),
  fc.record({ kind: fc.constant('release' as const), p: projectIdx, h: holderIdx }),
  { arbitrary: fc.record({ kind: fc.constant('advance' as const), ms: advanceMs }), weight: 2 },
)

/** One stored row per project; an expired row stays until replaced or released. */
type ModelRow = { holderId: string; operation: string; acquiredAt: number; renewedAt: number }

const isLive = (row: ModelRow | undefined, now: number): row is ModelRow =>
  row !== undefined && now < row.renewedAt + PROJECT_LOCK_TTL_MS

describe.each(AGENT_BACKEND_NAMES)('Property 2 on %s storage.projectLocks', (name) => {
  it('matches a one-row-per-project model with a 60 s expiry', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(storageOpArb, { minLength: 1, maxLength: 40 }), async (ops) => {
        await withBackend(name, async ({ storage, clock }) => {
          const locks = storage.projectLocks
          const model = new Map<string, ModelRow>()

          for (const step of ops) {
            const now = clock.ms()
            if (step.kind === 'advance') {
              clock.advance(step.ms)
            } else {
              const projectId = PROJECTS[step.p]
              const holderId = `h${step.h}`
              const row = model.get(projectId)
              if (step.kind === 'acquire') {
                const operation = OPERATIONS[step.op]
                const result = await locks.acquire({ projectId, holderId, operation, now, ttlMs: PROJECT_LOCK_TTL_MS })
                if (isLive(row, now) && row.holderId !== holderId) {
                  // R4.10: busy, naming the current holder's operation.
                  expect(result).toEqual({ ok: false, heldBy: { operation: row.operation, since: iso(row.acquiredAt) } })
                } else {
                  // R4.9, R4.11: free, expired, or already this holder's.
                  expect(result).toEqual({ ok: true })
                  const acquiredAt = row && row.holderId === holderId ? row.acquiredAt : now
                  model.set(projectId, { holderId, operation, acquiredAt, renewedAt: now })
                }
              } else if (step.kind === 'renew') {
                const renewed = await locks.renew(projectId, holderId, now, PROJECT_LOCK_TTL_MS)
                const mine = row !== undefined && row.holderId === holderId
                expect(renewed).toBe(mine)
                if (mine) model.set(projectId, { ...row, renewedAt: now })
              } else {
                await locks.release(projectId, holderId)
                if (row?.holderId === holderId) model.delete(projectId)
              }
            }

            // After every step: each project has the model's single live holder, or none.
            const at = clock.ms()
            for (const projectId of PROJECTS) {
              const row = model.get(projectId)
              const expected = isLive(row, at) ? { operation: row.operation, since: iso(row.acquiredAt) } : null
              expect(await locks.holder(projectId, at)).toEqual(expected)
            }
          }
        })
      }),
      { numRuns: NUM_RUNS },
    )
  })
})

// --- Level 2: createDatabaseProjectLock across simulated processes ------------------

const INSTANCES = 3

type LockOp =
  | { kind: 'acquire'; i: number; p: number; op: number }
  | { kind: 'release'; h: number }
  | { kind: 'releaseAll'; i: number }
  | { kind: 'crash'; i: number }
  | { kind: 'advance'; ms: number }

const instanceIdx = fc.nat({ max: INSTANCES - 1 })

const lockOpArb: fc.Arbitrary<LockOp> = fc.oneof(
  { arbitrary: fc.record({ kind: fc.constant('acquire' as const), i: instanceIdx, p: projectIdx, op: operationIdx }), weight: 4 },
  { arbitrary: fc.record({ kind: fc.constant('release' as const), h: fc.nat({ max: 15 }) }), weight: 2 },
  fc.record({ kind: fc.constant('releaseAll' as const), i: instanceIdx }),
  fc.record({ kind: fc.constant('crash' as const), i: instanceIdx }),
  { arbitrary: fc.record({ kind: fc.constant('advance' as const), ms: advanceMs }), weight: 3 },
)

type FakeTimer = { id: number; instance: number; cb: () => void; ms: number; nextAt: number; active: boolean }

/** A handle as the model sees it. `renewing` mirrors whether its timer should still run. */
type ModelHandle = {
  handle: ProjectLockHandle
  instance: number
  projectId: string
  operation: string
  timerId: number
  released: boolean
  renewing: boolean
}

type ModelLock = { handle: ModelHandle; acquiredAt: number; renewedAt: number }

const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

describe.each(AGENT_BACKEND_NAMES)('Property 2 on %s via createDatabaseProjectLock', (name) => {
  it('keeps one holder per project across processes, frees on release, and frees a crashed holder after 60 s', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(lockOpArb, { minLength: 1, maxLength: 40 }), async (ops) => {
        await withBackend(name, async ({ storage, clock }) => {
          const timers: FakeTimer[] = []
          const crashed = new Set<number>()
          const lockFor = (instance: number): DatabaseProjectLock =>
            createDatabaseProjectLock({
              storage: () => storage,
              now: () => clock.ms(),
              ownerId: `owner-${instance}`,
              setInterval: (cb, ms) => {
                const timer = { id: timers.length, instance, cb, ms, nextAt: clock.ms() + ms, active: true }
                timers.push(timer)
                return timer
              },
              clearInterval: (t) => {
                ;(t as FakeTimer).active = false
              },
            })
          const instances = Array.from({ length: INSTANCES }, (_, i) => lockFor(i))
          const handles: ModelHandle[] = []
          const model = new Map<string, ModelLock>()

          const releaseInModel = (h: ModelHandle) => {
            if (h.released) return
            h.released = true
            h.renewing = false
            if (model.get(h.projectId)?.handle === h) model.delete(h.projectId)
          }

          for (const step of ops) {
            const now = clock.ms()
            if (step.kind === 'acquire') {
              if (crashed.has(step.i)) continue
              const projectId = PROJECTS[step.p]
              const operation = OPERATIONS[step.op]
              const current = model.get(projectId)
              const result = await instances[step.i].acquire(projectId, operation)
              if (current && now < current.renewedAt + PROJECT_LOCK_TTL_MS) {
                expect(result).toEqual({
                  ok: false,
                  reason: 'project_busy',
                  projectId,
                  heldBy: { operation: current.handle.operation, since: iso(current.acquiredAt) },
                })
              } else {
                expect(result).toMatchObject({ ok: true, projectId, operation })
                if (!result.ok) continue
                const h: ModelHandle = {
                  handle: result,
                  instance: step.i,
                  projectId,
                  operation,
                  timerId: timers.length - 1,
                  released: false,
                  renewing: true,
                }
                handles.push(h)
                model.set(projectId, { handle: h, acquiredAt: now, renewedAt: now })
              }
            } else if (step.kind === 'release') {
              const h = handles[step.h]
              if (!h || crashed.has(h.instance)) continue
              await h.handle.release() // idempotent; only frees this handle's row
              releaseInModel(h)
            } else if (step.kind === 'releaseAll') {
              if (crashed.has(step.i)) continue
              await instances[step.i].releaseAll()
              for (const h of handles) if (h.instance === step.i) releaseInModel(h)
            } else if (step.kind === 'crash') {
              // The process dies: its timers stop, nothing is released.
              crashed.add(step.i)
              for (const t of timers) if (t.instance === step.i) t.active = false
              for (const h of handles) if (h.instance === step.i) h.renewing = false
            } else {
              // Fire due renewal timers in time order, moving the clock to each.
              const target = now + step.ms
              for (;;) {
                const due = timers
                  .filter((t) => t.active && t.nextAt <= target)
                  .sort((a, b) => a.nextAt - b.nextAt || a.id - b.id)[0]
                if (!due) break
                clock.set(due.nextAt)
                due.nextAt += due.ms
                const h = handles.find((x) => x.timerId === due.id)!
                const row = model.get(h.projectId)
                due.cb()
                await flush()
                if (row?.handle === h) row.renewedAt = clock.ms()
                else h.renewing = false // renew finds no row of its own and stops
              }
              clock.set(target)
            }

            // A released or superseded handle stops its renewal timer.
            for (const h of handles) expect(timers[h.timerId].active).toBe(h.renewing)

            // Every process sees the same single live holder per project, or none.
            const at = clock.ms()
            for (const projectId of PROJECTS) {
              const current = model.get(projectId)
              const expected =
                current && at < current.renewedAt + PROJECT_LOCK_TTL_MS
                  ? { operation: current.handle.operation, since: iso(current.acquiredAt) }
                  : null
              for (const lock of instances) expect(await lock.holder(projectId)).toEqual(expected)
            }
          }

          for (const lock of instances) await lock.releaseAll()
        })
      }),
      { numRuns: NUM_RUNS },
    )
  })
})
