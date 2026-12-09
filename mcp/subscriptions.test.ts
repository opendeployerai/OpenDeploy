// Subscriptions and the change detector (R22.4, R4.13) on MemoryStorage with
// injected timers, clock, and stat. The last block subscribes through a real
// SDK Client over the in-memory transport and receives
// notifications/resources/updated.
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { ResourceUpdatedNotificationSchema } from '@modelcontextprotocol/sdk/types.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryStorage } from '@/lib/storage/memory'
import type { Environment } from '@/lib/storage/types'
import type { NewApprovalRequest } from './approvals/service'
import type { NewAgentJob } from './jobs/service'
import { RESOURCE_NOT_FOUND, resourceUris } from './resources'
import {
  CHANGE_DETECTOR_INTERVAL_MS,
  FAILURE_LOG_INTERVAL_MS,
  affectedUris,
  canonicalResourceUri,
  createChangeDetector,
  registerSubscriptions,
  type ChangeDetector,
  type ChangeDetectorDeps,
  type FileStat,
} from './subscriptions'

const T0 = '2025-01-01T00:00:00.000Z'

let storage: MemoryStorage
let dev: Environment
let qa: Environment

function jobInput(overrides: Partial<NewAgentJob> & Pick<NewAgentJob, 'id'>): NewAgentJob {
  return {
    kind: 'deployment', mode: 'sample', phase: 'tracking', ownerId: 'o', heartbeatAt: 0, cancelRequested: false,
    deploymentId: null, validationJobId: null, promotionId: null, projectId: null, pipelineRunId: null, approvalId: null,
    step: null, progress: null, storedStatus: 'running', result: null, errorCode: null, errorMessage: null,
    clientName: null, clientVersion: null, sessionId: null, createdAt: T0, finishedAt: null, ...overrides,
  }
}

function approvalInput(deploymentId: string, overrides: Partial<NewApprovalRequest> = {}): NewApprovalRequest {
  return {
    kind: 'deployment',
    binding: { deploymentId, selectionHash: 'h', validationId: '0Af000000000001', targetEnvironmentId: qa.id, targetLabel: 'QA', testLevel: 'RunLocalTests' },
    bindingHash: 'a'.repeat(64), clientIdentity: null, agentJobId: null, requestedAt: T0, expiresAt: '2025-01-02T00:00:00.000Z',
    ...overrides,
  }
}

function deployment(name = 'Release') {
  return storage.deployments.create({
    mode: 'sample', name, sourceEnvId: dev.id, targetEnvId: qa.id, sourceUsername: dev.username, targetUsername: qa.username,
    sourceLabel: dev.label, targetLabel: qa.label, targetOrgType: qa.orgType, selectionHash: 'h',
  })
}

/** A detector with manual timers, a manual clock, and recorded logs. */
function harness(extra: Partial<ChangeDetectorDeps> = {}) {
  let fire: (() => void) | null = null
  let intervalMs: number | null = null
  let clock = 0
  const logs: string[] = []
  const detector = createChangeDetector({
    storage: () => storage,
    now: () => clock,
    timers: {
      setInterval: (fn, ms) => {
        fire = fn
        intervalMs = ms
        return 1
      },
      clearInterval: () => {
        fire = null
      },
    },
    log: (m) => logs.push(m),
    ...extra,
  })
  const sent: { session: string; uri: string }[] = []
  const session = (id: string) => detector.addSession(id, async (uri) => void sent.push({ session: id, uri }))
  return {
    detector,
    sent,
    logs,
    session,
    advance: (ms: number) => (clock += ms),
    get fire() {
      return fire
    },
    get intervalMs() {
      return intervalMs
    },
  }
}

beforeEach(async () => {
  storage = new MemoryStorage()
  dev = await storage.environments.create({ username: 'dev@x', alias: null, label: 'Dev', orgType: 'sandbox', instanceUrl: null, mode: 'sample' })
  qa = await storage.environments.create({ username: 'qa@x', alias: null, label: 'QA', orgType: 'sandbox', instanceUrl: null, mode: 'sample' })
})

describe('affectedUris', () => {
  it('maps a deployment to its URI and the job and log URIs of its jobs', async () => {
    const d = await deployment()
    await storage.agentJobs.create(jobInput({ id: 'job_a', deploymentId: d.id }))
    expect(await affectedUris({ entity: 'deployment', entityId: d.id, seq: 1 }, { storage })).toEqual([
      resourceUris.deployment(d.id),
      resourceUris.job('job_a'),
      resourceUris.jobLog('job_a'),
    ])
  })

  it('maps a job row to the job and its log', async () => {
    expect(await affectedUris({ entity: 'job', entityId: 'job_x', seq: 1 }, { storage })).toEqual([resourceUris.job('job_x'), resourceUris.jobLog('job_x')])
  })

  it('maps an approval to itself, its deployment, job, and promotion', async () => {
    const d = await deployment()
    const a = await storage.approvals.create(
      approvalInput(d.id, { kind: 'promotion', agentJobId: 'job_p', binding: { ...approvalInput(d.id).binding, promotion: { projectId: 'p:1', promotionId: 'P-0001', branchCommit: 'c' } } }),
    )
    expect(new Set(await affectedUris({ entity: 'approval', entityId: a.id, seq: 1 }, { storage }))).toEqual(
      new Set([
        resourceUris.approval(a.id),
        resourceUris.deployment(d.id),
        resourceUris.job('job_p'),
        resourceUris.jobLog('job_p'),
        resourceUris.promotion('p:1', 'P-0001'),
      ]),
    )
  })

  it('maps project, promotion, and pipeline_run rows', async () => {
    const project = await storage.projects.create({ mode: 'sample', label: 'P', root: '/tmp/p', defaultPackageDir: 'force-app' })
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
    await storage.agentJobs.create(jobInput({ id: 'job_p', kind: 'promotion', projectId: project.id, promotionId: promotion.id }))
    const promotionUri = resourceUris.promotion(project.id, promotion.id)
    expect(promotionUri).toContain('%3A')

    expect(await affectedUris({ entity: 'project', entityId: project.id, seq: 1 }, { storage })).toEqual([resourceUris.pipeline(project.id)])
    expect(await affectedUris({ entity: 'promotion', entityId: `${project.id}:${promotion.id}`, seq: 1 }, { storage })).toEqual([
      promotionUri,
      resourceUris.job('job_p'),
      resourceUris.jobLog('job_p'),
    ])
    expect(await affectedUris({ entity: 'pipeline_run', entityId: run.id, seq: 1 }, { storage })).toEqual([
      promotionUri,
      resourceUris.job('job_p'),
      resourceUris.jobLog('job_p'),
    ])
    expect(await affectedUris({ entity: 'pipeline_run', entityId: 'gone', seq: 1 }, { storage })).toEqual([])
  })

  it('matches a job log subscription with a cursor as the log', () => {
    expect(canonicalResourceUri(resourceUris.jobLog('job_a', 'abc'))).toBe(resourceUris.jobLog('job_a'))
  })
})

describe('ChangeDetector', () => {
  it('starts one 2 s timer, from the current maximum, with no replay', async () => {
    const h = harness()
    const d = await deployment()
    h.session('s1')
    h.detector.subscribe('s1', resourceUris.deployment(d.id))
    h.detector.start()
    h.detector.start()
    expect(h.intervalMs).toBe(CHANGE_DETECTOR_INTERVAL_MS)
    await h.detector.tick()
    expect(h.detector.cursor).toBe(await storage.changeFeed.currentSeq())
    expect(h.sent).toEqual([])

    await storage.deployments.queue(d.id)
    h.fire?.()
    await h.detector.tick()
    expect(h.sent).toEqual([{ session: 's1', uri: resourceUris.deployment(d.id) }])
    h.detector.stop()
    expect(h.fire).toBeNull()
  })

  it('notifies once per subscribed URI per tick, and never an unsubscribed URI', async () => {
    const h = harness()
    const d = await deployment()
    const other = await deployment('Other')
    await storage.agentJobs.create(jobInput({ id: 'job_a', deploymentId: d.id }))
    h.session('s1')
    h.session('s2')
    h.detector.subscribe('s1', resourceUris.deployment(d.id))
    h.detector.subscribe('s1', resourceUris.jobLog('job_a', 'cur'))
    h.detector.subscribe('s2', resourceUris.deployment(other.id))
    await h.detector.tick()

    // Three writes touch the deployment, one the job.
    await storage.deployments.queue(d.id)
    await storage.deployments.markRunning(d.id, T0)
    await storage.agentJobs.update('job_a', { step: 'x' })
    await h.detector.tick()
    expect(h.sent).toEqual([
      { session: 's1', uri: resourceUris.deployment(d.id) },
      { session: 's1', uri: resourceUris.jobLog('job_a', 'cur') },
    ])

    h.sent.length = 0
    h.detector.unsubscribe('s1', resourceUris.deployment(d.id))
    await storage.agentJobs.update('job_a', { step: 'y' })
    await storage.deployments.queue(other.id)
    await h.detector.tick()
    expect(h.sent).toEqual([
      { session: 's1', uri: resourceUris.jobLog('job_a', 'cur') },
      { session: 's2', uri: resourceUris.deployment(other.id) },
    ])

    h.sent.length = 0
    h.detector.dropSession('s2')
    await storage.deployments.markRunning(other.id, T0)
    await h.detector.tick()
    expect(h.sent).toEqual([])
  })

  it('advances the cursor only after notifying, and keeps it when a read fails', async () => {
    let release: () => void = () => undefined
    let sending = false
    const h = harness()
    const d = await deployment()
    h.detector.addSession('s1', () => {
      sending = true
      return new Promise<void>((r) => (release = r))
    })
    h.detector.subscribe('s1', resourceUris.deployment(d.id))
    await h.detector.tick()
    const start = h.detector.cursor

    await storage.deployments.queue(d.id)
    const pending = h.detector.tick()
    await vi.waitFor(() => expect(sending).toBe(true))
    expect(h.detector.cursor).toBe(start)
    release()
    await pending
    expect(h.detector.cursor).toBe(await storage.changeFeed.currentSeq())

    // A failed lookup keeps the cursor; the next tick delivers the change.
    const h2 = harness()
    h2.session('s1')
    h2.detector.subscribe('s1', resourceUris.deployment(d.id))
    await h2.detector.tick()
    const before = h2.detector.cursor
    await storage.deployments.markRunning(d.id, T0)
    const spy = vi.spyOn(storage.agentJobs, 'findByDeployment').mockRejectedValueOnce(new Error('database is locked'))
    await h2.detector.tick()
    expect(h2.detector.cursor).toBe(before)
    expect(h2.sent).toEqual([])
    await h2.detector.tick()
    expect(h2.sent).toEqual([{ session: 's1', uri: resourceUris.deployment(d.id) }])
    expect(h2.detector.cursor).toBe(await storage.changeFeed.currentSeq())
    spy.mockRestore()
  })

  it('logs read failures at most once per minute', async () => {
    const h = harness()
    await h.detector.tick()
    const spy = vi.spyOn(storage.changeFeed, 'currentSeq').mockRejectedValue(new Error('SQLITE_BUSY'))
    for (let i = 0; i < 30; i++) {
      await h.detector.tick()
      h.advance(CHANGE_DETECTOR_INTERVAL_MS)
    }
    expect(h.logs).toHaveLength(1)
    expect(h.logs[0]).toContain('SQLITE_BUSY')
    h.advance(FAILURE_LOG_INTERVAL_MS)
    await h.detector.tick()
    expect(h.logs).toHaveLength(2)
    spy.mockRestore()
  })

  it('follows the sequence down after a purge of every row', async () => {
    const h = harness()
    const d = await deployment()
    h.session('s1')
    h.detector.subscribe('s1', resourceUris.deployment(d.id))
    await h.detector.tick()
    await storage.changeFeed.purgeOlderThan(1_000)
    await h.detector.tick()
    expect(h.detector.cursor).toBe(0)
    await storage.deployments.queue(d.id)
    await h.detector.tick()
    expect(h.sent).toEqual([{ session: 's1', uri: resourceUris.deployment(d.id) }])
  })

  it('compares mtime and size of subscribed project files', async () => {
    const sig: FileStat = { mtimeMs: 1, size: 10 }
    let missing = false
    const stat = vi.fn(async () => {
      if (missing) throw Object.assign(new Error('gone'), { code: 'ENOENT' })
      return { ...sig }
    })
    const h = harness({ stat })
    const project = await storage.projects.create({ mode: 'sample', label: 'P', root: '/tmp/p', defaultPackageDir: 'force-app' })
    const uri = resourceUris.projectFile(project.id)
    h.session('s1')
    await h.detector.tick()
    expect(stat).not.toHaveBeenCalled()

    h.detector.subscribe('s1', uri)
    await h.detector.tick() // baseline
    await h.detector.tick()
    expect(h.sent).toEqual([])

    sig.size = 11
    await h.detector.tick()
    sig.mtimeMs = 2
    await h.detector.tick()
    missing = true
    await h.detector.tick()
    await h.detector.tick()
    expect(h.sent.map((s) => s.uri)).toEqual([uri, uri, uri])
  })

  it('skips a URI the visibility check hides', async () => {
    const h = harness({ visible: async () => false })
    const d = await deployment()
    h.session('s1')
    h.detector.subscribe('s1', resourceUris.deployment(d.id))
    await h.detector.tick()
    await storage.deployments.queue(d.id)
    await h.detector.tick()
    expect(h.sent).toEqual([])
    expect(h.detector.cursor).toBe(await storage.changeFeed.currentSeq())
  })
})

describe('registerSubscriptions over an SDK client', () => {
  let detector: ChangeDetector

  afterEach(() => {
    detector?.stop()
    vi.useRealTimers()
  })

  it('sends notifications/resources/updated for a subscribed resource and stops after unsubscribe', async () => {
    vi.useFakeTimers()
    detector = createChangeDetector({ storage: () => storage, log: () => undefined })
    const server = new McpServer({ name: 'opendeploy', version: '0.0.0' }, { capabilities: { resources: {} } })
    const drop = registerSubscriptions(server, { detector, sessionId: 'session-1' })
    expect(detector.running).toBe(true)

    const client = new Client({ name: 'test', version: '1.0.0' })
    const updates: string[] = []
    client.setNotificationHandler(ResourceUpdatedNotificationSchema, (n) => void updates.push(n.params.uri))
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await Promise.all([server.connect(serverSide), client.connect(clientSide)])
    expect(client.getServerCapabilities()?.resources?.subscribe).toBe(true)

    const d = await deployment()
    const uri = resourceUris.deployment(d.id)
    await vi.advanceTimersByTimeAsync(0) // the start tick reads the current maximum
    await client.subscribeResource({ uri })
    await expect(client.subscribeResource({ uri: 'opendeploy://nope/1' })).rejects.toMatchObject({ code: RESOURCE_NOT_FOUND })

    await storage.deployments.queue(d.id)
    await storage.deployments.markRunning(d.id, T0)
    await vi.advanceTimersByTimeAsync(CHANGE_DETECTOR_INTERVAL_MS)
    await vi.waitFor(() => expect(updates).toEqual([uri]))

    await client.unsubscribeResource({ uri })
    await storage.deployments.finish(d.id, { status: 'succeeded', finishedAt: T0, steps: [], errors: [], testFailures: [], failureMessage: null })
    await vi.advanceTimersByTimeAsync(CHANGE_DETECTOR_INTERVAL_MS * 2)
    expect(updates).toEqual([uri])

    await client.close()
    drop()
  })
})
