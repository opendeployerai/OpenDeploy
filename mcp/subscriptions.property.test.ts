// Feature: mcp-server, Property 52: Resource subscribers are notified once per change and never for unsubscribed resources
// **Validates: Requirements 22.4, 4.13**
//
// Model-based. A fixed fixture (deployments, jobs, a project with a pipeline,
// a promotion, and a pipeline run) is written first. Then a random sequence of
// operations runs against one ChangeDetector:
//
//   - storage writes that feed the change feed (deployment progress, job
//     updates, approval creates, promotion and run updates, pipeline flags);
//   - addSession, dropSession, subscribe, and unsubscribe for three sessions
//     and a pool of URIs (job logs with and without `?cursor`, a hidden URI,
//     a project file, and URIs no write touches);
//   - ticks, some with an injected read failure (the change feed, or the
//     lookups `affectedUris` makes) or a session whose send rejects.
//
// The model keeps the canonical URIs affected by writes since the last
// successful tick, worked out from the fixture's links (not by calling
// `affectedUris`). After each tick it checks that every session got exactly
// one send per subscribed URI string whose canonical form was affected, none
// for an unsubscribed, dropped-session, or hidden URI, none on the first tick
// (writes before the detector started), and that a failed read sends nothing,
// keeps the cursor, and delivers on the next successful tick. A send that
// rejects counts as sent and is not repeated.
//
// Backends: MemoryStorage, and two SqliteStorage connections to one database
// file (R4.13: writes arrive through either connection, the detector reads
// through one, as another process would).

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { MemoryStorage } from '../lib/storage/memory'
import { SqliteStorage } from '../lib/storage/sqlite'
import type { Storage } from '../lib/storage/types'
import type { NewApprovalRequest } from './approvals/service'
import type { NewAgentJob } from './jobs/service'
import { resourceUris } from './resources'
import { createChangeDetector } from './subscriptions'

const T0 = '2025-01-01T00:00:00.000Z'

// --- Fixture -------------------------------------------------------------------

type Fixture = {
  dev: string
  qa: string
  /** D0 running with job J0; D1 running, bound by approvals; D2 linked from the run; D3 never written. */
  deployments: [string, string, string, string]
  /** J0 → D0; J1 → approvals; J2 → the promotion (active); J3 unlinked. */
  jobs: [string, string, string, string]
  projectId: string
  pipelineId: string
  promotionId: string
  promotionState: string
  runId: string
}

const JOB_IDS: Fixture['jobs'] = ['job_d0', 'job_ap', 'job_pr', 'job_x']

function jobInput(id: string, overrides: Partial<NewAgentJob> = {}): NewAgentJob {
  return {
    id, kind: 'deployment', mode: 'sample', phase: 'tracking', ownerId: 'o', heartbeatAt: 0, cancelRequested: false,
    deploymentId: null, validationJobId: null, promotionId: null, projectId: null, pipelineRunId: null, approvalId: null,
    step: null, progress: null, storedStatus: 'running', result: null, errorCode: null, errorMessage: null,
    clientName: null, clientVersion: null, sessionId: null, createdAt: T0, finishedAt: null, ...overrides,
  }
}

async function writeFixture(storage: Storage, root: string): Promise<Fixture> {
  const env = (label: string) =>
    storage.environments.create({ username: `${label}@x`, alias: null, label, orgType: 'sandbox', instanceUrl: null, mode: 'sample' })
  const dev = await env('Dev')
  const qa = await env('QA')
  const uat = await env('UAT')
  const deployment = async (name: string, target: typeof qa, run: boolean) => {
    const d = await storage.deployments.create({
      mode: 'sample', name, sourceEnvId: dev.id, targetEnvId: target.id, sourceUsername: dev.username, targetUsername: target.username,
      sourceLabel: dev.label, targetLabel: target.label, targetOrgType: target.orgType, selectionHash: 'h',
    })
    if (run) {
      await storage.deployments.queue(d.id)
      const r = await storage.deployments.markRunning(d.id, T0)
      if (!r.ok) throw new Error(`fixture: markRunning ${r.reason}`)
    }
    return d.id
  }
  const d0 = await deployment('D0', qa, true)
  const d1 = await deployment('D1', uat, true)
  const d2 = await deployment('D2', qa, false)
  const d3 = await deployment('D3', uat, false)

  const project = await storage.projects.create({ mode: 'sample', label: 'P', root, defaultPackageDir: 'force-app' })
  const pipeline = await storage.pipelines.save({
    projectId: project.id,
    mainBranch: 'main',
    stages: [{ environmentId: dev.id, envBranch: 'dev' }, { environmentId: qa.id, envBranch: 'qa' }],
  })
  const promotion = await storage.promotions.create({
    projectId: project.id, sourceStageId: pipeline.stages[0].id, destStageId: pipeline.stages[1].id, storyIds: [], isBackPromotion: false, destEnvBranch: 'qa',
  })
  const run = await storage.pipelineRuns.create({
    promotionId: promotion.id, projectId: project.id, sourceStageId: pipeline.stages[0].id, destStageId: pipeline.stages[1].id, storyIds: [], branch: promotion.branch,
  })
  await storage.pipelineRuns.update(run.id, { deploymentId: d2 })

  await storage.agentJobs.create(jobInput(JOB_IDS[0], { deploymentId: d0 }))
  await storage.agentJobs.create(jobInput(JOB_IDS[1]))
  await storage.agentJobs.create(jobInput(JOB_IDS[2], { kind: 'promotion', projectId: project.id, promotionId: promotion.id }))
  await storage.agentJobs.create(jobInput(JOB_IDS[3]))

  return {
    dev: dev.id, qa: qa.id, deployments: [d0, d1, d2, d3], jobs: JOB_IDS, projectId: project.id, pipelineId: pipeline.id,
    promotionId: promotion.id, promotionState: promotion.state, runId: run.id,
  }
}

const approvalId = (n: number) => `AP${String(n).padStart(4, '0')}`

// --- URI pool ------------------------------------------------------------------

/** A subscribable URI and its canonical key, built independently of canonicalResourceUri. */
type PoolUri = (f: Fixture) => { uri: string; key: string }
const same = (uri: string) => ({ uri, key: uri })

const POOL: readonly PoolUri[] = [
  (f) => same(resourceUris.deployment(f.deployments[0])),
  (f) => same(resourceUris.deployment(f.deployments[1])),
  (f) => same(resourceUris.deployment(f.deployments[2])),
  (f) => same(resourceUris.deployment(f.deployments[3])),
  (f) => same(resourceUris.job(f.jobs[0])),
  (f) => same(resourceUris.jobLog(f.jobs[0])),
  (f) => ({ uri: resourceUris.jobLog(f.jobs[0], 'c1'), key: resourceUris.jobLog(f.jobs[0]) }),
  (f) => ({ uri: resourceUris.jobLog(f.jobs[0], 'c2'), key: resourceUris.jobLog(f.jobs[0]) }),
  (f) => same(resourceUris.job(f.jobs[1])),
  (f) => ({ uri: resourceUris.jobLog(f.jobs[1], 'x'), key: resourceUris.jobLog(f.jobs[1]) }),
  (f) => same(resourceUris.job(f.jobs[2])),
  (f) => same(resourceUris.jobLog(f.jobs[2])),
  (f) => same(resourceUris.job(f.jobs[3])),
  () => same(resourceUris.approval(approvalId(1))),
  () => same(resourceUris.approval(approvalId(2))),
  () => same(resourceUris.approval(approvalId(3))),
  (f) => same(resourceUris.promotion(f.projectId, f.promotionId)),
  (f) => same(resourceUris.pipeline(f.projectId)),
  (f) => same(resourceUris.projectFile(f.projectId)),
  // Hidden by the visibility check (R6.7).
  (f) => ({ uri: resourceUris.jobLog(f.jobs[3], 'h'), key: resourceUris.jobLog(f.jobs[3]) }),
]

const hiddenKey = (f: Fixture) => resourceUris.jobLog(f.jobs[3])

// --- Operations ----------------------------------------------------------------

const WRITES = ['dep0', 'dep1', 'job0', 'job1', 'job2', 'job3', 'approval', 'approvalPromo', 'promotion', 'run', 'pipeline'] as const
type WriteKind = (typeof WRITES)[number]
type TickFailure = 'none' | 'feed' | 'lookup' | 'send'

type Op =
  | { kind: 'write'; w: WriteKind; via: 0 | 1 }
  | { kind: 'subscribe' | 'unsubscribe'; s: number; u: number }
  | { kind: 'add' | 'drop'; s: number }
  | { kind: 'tick'; fail: TickFailure; failSession: number }

const SESSIONS = ['s1', 's2', 's3'] as const
const session = fc.nat({ max: SESSIONS.length - 1 })
const poolIndex = fc.nat({ max: POOL.length - 1 })

const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 6, arbitrary: fc.record({ kind: fc.constant('write' as const), w: fc.constantFrom(...WRITES), via: fc.constantFrom<0 | 1>(0, 1) }) },
  { weight: 5, arbitrary: fc.record({ kind: fc.constant('subscribe' as const), s: session, u: poolIndex }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('unsubscribe' as const), s: session, u: poolIndex }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('add' as const), s: session }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('drop' as const), s: session }) },
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant('tick' as const),
      fail: fc.constantFrom<TickFailure>('none', 'none', 'none', 'feed', 'lookup', 'send'),
      failSession: session,
    }),
  },
)

/** Sessions are registered up front most of the time, so subscriptions take. */
const scenarioArb = fc.record({
  initialSessions: fc.subarray([0, 1, 2]),
  ops: fc.array(opArb, { minLength: 10, maxLength: 60, size: 'max' }),
})

// --- Backends ------------------------------------------------------------------

type Variant = 'MemoryStorage' | 'SqliteStorage x2'

type World = {
  /** Write connections; `via` picks one (both are the same store in memory). */
  writers: [Storage, Storage]
  /** The connection the detector reads. */
  reader: Storage
  root: string
  dispose(): void
}

function openWorld(variant: Variant): World {
  const dir = mkdtempSync(join(tmpdir(), 'opendeploy-subs-prop-'))
  if (variant === 'MemoryStorage') {
    const storage = new MemoryStorage()
    return { writers: [storage, storage], reader: storage, root: dir, dispose: () => rmSync(dir, { recursive: true, force: true }) }
  }
  const path = join(dir, 'opendeploy.db')
  let n = 0
  const ids = (prefix: string) => () => `${prefix}-${String(++n).padStart(4, '0')}`
  const a = new SqliteStorage({ path, newId: ids('a') })
  const b = new SqliteStorage({ path, newId: ids('b') })
  return {
    writers: [a, b],
    reader: b,
    root: dir,
    dispose: () => {
      a.close()
      b.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

// --- Read failure injection ------------------------------------------------------

const FEED_READS: Record<string, readonly string[]> = { changeFeed: ['currentSeq', 'since'] }
const LOOKUP_READS: Record<string, readonly string[]> = {
  agentJobs: ['findByDeployment', 'listActive'],
  approvals: ['get'],
  pipelineRuns: ['get'],
}

/** A view of `storage` whose listed methods reject; `threw` records whether one was called. */
function failingView(storage: Storage, failing: Record<string, readonly string[]>) {
  const state = { threw: false }
  const view = new Proxy(storage, {
    get(target, prop) {
      const ns = Reflect.get(target, prop) as unknown
      const methods = typeof prop === 'string' ? failing[prop] : undefined
      if (!methods || typeof ns !== 'object' || ns === null) return ns
      return new Proxy(ns as object, {
        get(t, p) {
          const v = Reflect.get(t, p) as unknown
          if (typeof v !== 'function') return v
          if (typeof p === 'string' && methods.includes(p)) {
            return async () => {
              state.threw = true
              throw new Error('database is locked')
            }
          }
          return (...args: unknown[]) => (v as (...a: unknown[]) => unknown).apply(t, args)
        },
      })
    },
  })
  return { view, state }
}

// --- Run -------------------------------------------------------------------------

async function runScenario(variant: Variant, scenario: { initialSessions: number[]; ops: Op[] }) {
  const world = openWorld(variant)
  try {
    const f = await writeFixture(world.writers[0], world.root)
    const hidden = hiddenKey(f)

    let current: Storage = world.reader
    let failSendFor: string | null = null
    const sent: string[] = []
    const detector = createChangeDetector({
      storage: () => current,
      now: () => 0,
      log: () => undefined,
      stat: async () => ({ mtimeMs: 1, size: 1 }),
      visible: async (uri) => uri !== hidden,
    })
    const sinkFor = (id: string) => async (uri: string) => {
      sent.push(`${id} ${uri}`)
      if (failSendFor === id) throw new Error('transport closed')
    }

    // Model.
    const sessions = new Map<string, Set<string>>()
    const keyOf = new Map<string, string>()
    for (const p of POOL) {
      const { uri, key } = p(f)
      keyOf.set(uri, key)
    }
    let pending = new Set<string>()
    let started = false
    let approvals = 0
    let writeNo = 0

    const addSession = (id: string) => {
      detector.addSession(id, sinkFor(id))
      if (!sessions.has(id)) sessions.set(id, new Set())
    }
    for (const s of scenario.initialSessions) addSession(SESSIONS[s])

    const [d0, d1, d2] = f.deployments
    const promotionUri = resourceUris.promotion(f.projectId, f.promotionId)
    const jobKeys = (j: string) => [resourceUris.job(j), resourceUris.jobLog(j)]

    async function write(w: WriteKind, s: Storage): Promise<string[]> {
      writeNo += 1
      switch (w) {
        case 'dep0':
        case 'dep1': {
          const id = w === 'dep0' ? d0 : d1
          await s.deployments.recordProgress(id, { steps: [], polledAt: new Date(Date.parse(T0) + writeNo).toISOString() })
          return w === 'dep0' ? [resourceUris.deployment(d0), ...jobKeys(f.jobs[0])] : [resourceUris.deployment(d1)]
        }
        case 'job0':
        case 'job1':
        case 'job2':
        case 'job3': {
          const j = f.jobs[Number(w.slice(3))]
          await s.agentJobs.update(j, { step: `step-${writeNo}` })
          return jobKeys(j)
        }
        case 'approval':
        case 'approvalPromo': {
          const promo = w === 'approvalPromo'
          const input: NewApprovalRequest = {
            kind: promo ? 'promotion' : 'deployment',
            binding: {
              deploymentId: d1, selectionHash: 'h', validationId: '0Af000000000001', targetEnvironmentId: f.qa, targetLabel: 'QA', testLevel: 'RunLocalTests',
              ...(promo ? { promotion: { projectId: f.projectId, promotionId: f.promotionId, branchCommit: 'c' } } : {}),
            },
            bindingHash: writeNo.toString(16).padStart(64, '0'),
            clientIdentity: null,
            agentJobId: promo ? null : f.jobs[1],
            requestedAt: T0,
            expiresAt: '2025-01-02T00:00:00.000Z',
          }
          const created = await s.approvals.create(input)
          approvals += 1
          expect(created.id).toBe(approvalId(approvals))
          const extra = promo ? [promotionUri] : jobKeys(f.jobs[1])
          return [resourceUris.approval(created.id), resourceUris.deployment(d1), ...extra]
        }
        case 'promotion':
          await s.promotions.setState(f.projectId, f.promotionId, f.promotionState as never)
          return [promotionUri, ...jobKeys(f.jobs[2])]
        case 'run':
          await s.pipelineRuns.update(f.runId, { status: 'running' })
          return [promotionUri, resourceUris.deployment(d2), ...jobKeys(f.jobs[2])]
        case 'pipeline':
          await s.pipelines.setAutoValidate(f.pipelineId, writeNo % 2 === 0)
          return [resourceUris.pipeline(f.projectId)]
      }
    }

    for (const op of scenario.ops) {
      switch (op.kind) {
        case 'write':
          for (const k of await write(op.w, world.writers[op.via])) pending.add(k)
          break
        case 'add':
          addSession(SESSIONS[op.s])
          break
        case 'drop':
          detector.dropSession(SESSIONS[op.s])
          sessions.delete(SESSIONS[op.s])
          break
        case 'subscribe':
        case 'unsubscribe': {
          const { uri } = POOL[op.u](f)
          const id = SESSIONS[op.s]
          if (op.kind === 'subscribe') {
            detector.subscribe(id, uri)
            sessions.get(id)?.add(uri)
          } else {
            detector.unsubscribe(id, uri)
            sessions.get(id)?.delete(uri)
          }
          break
        }
        case 'tick': {
          const failing = op.fail === 'feed' ? FEED_READS : op.fail === 'lookup' ? LOOKUP_READS : null
          const injected = failing ? failingView(world.reader, failing) : null
          current = injected?.view ?? world.reader
          failSendFor = op.fail === 'send' ? SESSIONS[op.failSession] : null
          const cursorBefore = detector.cursor
          sent.length = 0
          await detector.tick()
          current = world.reader
          failSendFor = null
          const threw = injected?.state.threw ?? false

          const expected: string[] = []
          if (started && !threw) {
            for (const [id, uris] of sessions) {
              for (const uri of uris) {
                const key = keyOf.get(uri)!
                if (pending.has(key) && key !== hidden) expected.push(`${id} ${uri}`)
              }
            }
          }
          expect([...sent].sort()).toEqual(expected.sort())

          if (threw) {
            // A failed read keeps the cursor and the changes for the next tick.
            expect(detector.cursor).toBe(cursorBefore)
          } else {
            // The first tick (no replay) and every successful one consume the changes.
            started = true
            pending = new Set()
            expect(detector.cursor).toBe(await world.reader.changeFeed.currentSeq())
          }
          break
        }
      }
    }

    // A final clean tick delivers whatever is still pending, once.
    sent.length = 0
    await detector.tick()
    const expected: string[] = []
    if (started) {
      for (const [id, uris] of sessions) {
        for (const uri of uris) {
          const key = keyOf.get(uri)!
          if (pending.has(key) && key !== hidden) expected.push(`${id} ${uri}`)
        }
      }
    }
    expect([...sent].sort()).toEqual(expected.sort())
    sent.length = 0
    await detector.tick()
    expect(sent).toEqual([])
  } finally {
    world.dispose()
  }
}

describe('Property 52: resource subscribers are notified once per change and never for unsubscribed resources', () => {
  it.each<Variant>(['MemoryStorage', 'SqliteStorage x2'])('%s', async (variant) => {
    await fc.assert(
      fc.asyncProperty(scenarioArb, (scenario) => runScenario(variant, scenario)),
      { numRuns: 100 },
    )
  }, 300_000)
})
