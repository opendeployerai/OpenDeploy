import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createOrgRegistry } from '../environments/registry'
import { createMemoryCancellationStore, SampleOrgGateway } from '../salesforce/sample-gateway'
import { resetSimulatedOrgsForTests, SAMPLE_DEV_HUB_USERNAME } from '../salesforce/sample-orgs'
import { MemoryStorage } from '../storage/memory'
import { createOrgOperationMonitor, INTERRUPTED_MESSAGE, isDue, POLL_MS, type OrgOperationMonitorDeps } from './operation-monitor'
import { SampleLifecycleGateway } from './sample-gateway'
import { createOrgLifecycleService, type OrgLifecycleService } from './service'

const START = Date.parse('2026-05-04T12:00:00.000Z')
const USER = { kind: 'user' } as const

let clock: number
let dataDir: string
let storage: MemoryStorage
let gateway: SampleLifecycleGateway
let registry: ReturnType<typeof createOrgRegistry>
let service: OrgLifecycleService

function monitor(extra: Partial<OrgOperationMonitorDeps> = {}) {
  return createOrgOperationMonitor({
    storage: () => storage,
    gateway: async () => gateway,
    service: () => service,
    registry: () => registry,
    mode: () => 'sample',
    now: () => clock,
    isOwnerAlive: () => false,
    log: () => undefined,
    ...extra,
  })
}

beforeEach(async () => {
  resetSimulatedOrgsForTests()
  clock = START
  dataDir = await mkdtemp(path.join(tmpdir(), 'od-op-monitor-'))
  storage = new MemoryStorage()
  gateway = new SampleLifecycleGateway({ now: () => clock })
  const orgGateway = new SampleOrgGateway({ now: () => clock, cancellations: createMemoryCancellationStore() })
  registry = createOrgRegistry({ storage: () => storage, gateway: async () => orgGateway, mode: () => 'sample', now: () => clock })
  service = createOrgLifecycleService({
    gateway: async () => gateway,
    storage: () => storage,
    registry: () => registry,
    mode: () => 'sample',
    now: () => clock,
    dataDir: () => dataDir,
    ownerId: () => 'owner-test:1',
  })
  await storage.devHubs.set('sample', SAMPLE_DEV_HUB_USERNAME)
})

afterEach(async () => {
  resetSimulatedOrgsForTests()
  await rm(dataDir, { recursive: true, force: true })
})

describe('isDue', () => {
  it('is due when never polled and spaces reads by POLL_MS of the kind', () => {
    const op = { kind: 'scratch_create' as const, lastPolledAt: null, nextAttemptAt: null }
    expect(isDue(op, START)).toBe(true)
    const polled = { ...op, lastPolledAt: START }
    expect(isDue(polled, START + POLL_MS.scratch_create - 1)).toBe(false)
    expect(isDue(polled, START + POLL_MS.scratch_create)).toBe(true)
    expect(isDue({ kind: 'test_run', lastPolledAt: START, nextAttemptAt: null }, START + 5_000)).toBe(true)
    expect(isDue({ kind: 'sandbox_refresh', lastPolledAt: START, nextAttemptAt: null }, START + 59_999)).toBe(false)
  })

  it('waits for the backoff time', () => {
    const op = { kind: 'test_run' as const, lastPolledAt: START, nextAttemptAt: START + 20_000 }
    expect(isDue(op, START + 10_000)).toBe(false)
    expect(isDue(op, START + 20_000)).toBe(true)
  })
})

describe('OrgOperationMonitor', () => {
  it('finishes a scratch creation: managed org, Environment, and a Test_Run on the new org', async () => {
    const created = await service.createScratchOrg({ alias: 'feature', saveAsEnvironment: { label: 'Feature' } }, USER)
    expect(created.ok).toBe(true)
    if (!created.ok) return
    const m = monitor()

    // The sample creation is Active on the 3rd read; reads are 10 s apart (R6.11).
    await m.tick()
    expect((await storage.orgOperations.get(created.value.id))?.status).toBe('running')
    await m.tick() // too early: not read again
    expect((await storage.orgOperations.get(created.value.id))?.lastPolledAt).toBe(START)
    clock += POLL_MS.scratch_create
    await m.tick()
    clock += POLL_MS.scratch_create
    await m.tick()

    const done = await storage.orgOperations.get(created.value.id)
    expect(done?.status).toBe('succeeded')
    expect(done?.finishedAt).not.toBeNull()
    const result = done?.result as { username: string; environmentId: string | null }
    const managed = await storage.managedScratchOrgs.list('sample')
    expect(managed.map((row) => row.username)).toEqual([result.username])
    expect(managed[0].devHubUsername).toBe(SAMPLE_DEV_HUB_USERNAME)
    const env = (await storage.environments.list()).find((e) => e.username === result.username)
    expect(env?.label).toBe('Feature')
    expect(result.environmentId).toBe(env?.id)

    // A Test_Run completes on the 2nd read and stores its result (R9.6).
    const run = await service.startTests({ org: result.username, level: 'RunLocalTests' }, USER)
    expect(run.ok).toBe(true)
    if (!run.ok) return
    await m.tick()
    clock += POLL_MS.test_run
    await m.tick()
    const finished = await storage.orgOperations.get(run.value.id)
    expect(['succeeded', 'failed']).toContain(finished?.status)
    expect(finished?.result).toMatchObject({ passed: expect.any(Number), failed: expect.any(Number) })
  })

  it('does nothing while shouldTick is false (R12.6)', async () => {
    const created = await service.createScratchOrg({ alias: 'feature' }, USER)
    if (!created.ok) throw new Error('create failed')
    await monitor({ shouldTick: () => false }).tick()
    expect((await storage.orgOperations.get(created.value.id))?.lastPolledAt).toBeNull()
  })

  it('backs off after a failed read and fails the operation after 10 failures', async () => {
    const op = await storage.orgOperations.create({
      mode: 'sample',
      kind: 'test_run',
      status: 'running',
      targetKey: 'org:nobody@example.com',
      targetLabel: 'nobody',
      params: { org: 'nobody@example.com', level: 'RunLocalTests', classNames: null, agentSessionId: null },
      jobRef: '707000000000000AAA',
      actor: 'user',
    })
    const m = monitor({ backoffMs: () => 1_000 })
    await m.tick()
    let row = await storage.orgOperations.get(op.id)
    expect(row?.pollFailures).toBe(1)
    expect(row?.nextAttemptAt).toBe(clock + 1_000)
    for (let i = 0; i < 9; i++) {
      clock += POLL_MS.test_run
      await m.tick()
    }
    row = await storage.orgOperations.get(op.id)
    expect(row?.status).toBe('failed')
    expect(row?.errorMessage).toBeTruthy()
  })

  it('sweeps interrupted non-resumable operations once and skips live owners (R12.8)', async () => {
    const base = { mode: 'sample' as const, status: 'running' as const, params: {}, actor: 'user' as const }
    const dead = await storage.orgOperations.create({ ...base, kind: 'push', targetKey: 'org:a@x.com', targetLabel: 'a', ownerId: 'dead:1' })
    const live = await storage.orgOperations.create({ ...base, kind: 'pull', targetKey: 'org:b@x.com', targetLabel: 'b', ownerId: 'live:2' })
    const polled = await storage.orgOperations.create({
      ...base,
      kind: 'sandbox_refresh',
      targetKey: 'sandbox:00D:DEV',
      targetLabel: 'DEV',
      ownerId: 'dead:1',
      jobRef: 'DEV',
    })
    const m = monitor({ isOwnerAlive: (id) => id === 'live:2', shouldTick: () => true })
    await m.tick()
    expect(await storage.orgOperations.get(dead.id)).toMatchObject({ status: 'failed', errorMessage: INTERRUPTED_MESSAGE })
    expect((await storage.orgOperations.get(live.id))?.status).toBe('running')
    // A resumable kind is polled, not swept.
    expect((await storage.orgOperations.get(polled.id))?.errorMessage).not.toBe(INTERRUPTED_MESSAGE)
  })
})
