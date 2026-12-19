// Sample-mode integration tests for the org lifecycle (task 14.1; org-lifecycle
// R6.13, R6.14, R6.15, R7.6, R7.7, R10.8, R10.9, R11.4, R11.8, R12.5). Runs
// with `pnpm test:integration`, outside the default `vitest run`.
//
// Everything is real except the Salesforce side: the OrgLifecycleService, the
// Org_Registry, the OrgOperationMonitor, and storage (a SQLite file in a temp
// Data_Directory, and MemoryStorage) run over the sample gateways and the
// simulated sample org list. The monitor is ticked directly with an injected
// clock, moving it by the poll spacing of each kind between ticks. The sample
// gateway reports a scratch creation Active on the 3rd read and a sandbox copy
// Completed on the 3rd read.
//
// - Scratch org: created with save-as-Environment and a follow-up push; then a
//   deployment to its Environment is recorded, and deleting the org removes
//   the Environment and keeps the deployment.
// - Sandbox: created in the test (the built-in sample sandboxes do not follow
//   the <prod>.<name> username pattern), saved as an Environment, refreshed,
//   and authorized again after the refresh, then deleted.
// - Restart: a second monitor, over a reopened SQLite file, picks up scratch
//   creations, sandbox creations, and Test_Runs that were mid-operation.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resetConfigForTests } from '@/lib/config'
import { createOrgRegistry, type OrgRegistry } from '@/lib/environments/registry'
import { createOrgOperationMonitor, POLL_MS, type OrgOperationMonitor, type PolledKind } from '@/lib/orgs/operation-monitor'
import {
  SAMPLE_SANDBOX_READS_TO_COMPLETE,
  SAMPLE_SCRATCH_READS_TO_ACTIVE,
  SAMPLE_TEST_READS_TO_COMPLETE,
  SampleLifecycleGateway,
} from '@/lib/orgs/sample-gateway'
import { createOrgLifecycleService, type OrgLifecycleService } from '@/lib/orgs/service'
import { createInProcessProjectLock, type ProjectLock } from '@/lib/projects/lock'
import { createMemoryCancellationStore, SampleOrgGateway } from '@/lib/salesforce/sample-gateway'
import {
  findSimulatedOrg,
  removeSimulatedOrg,
  resetSimulatedOrgsForTests,
  SAMPLE_DEV_HUB_USERNAME,
  SAMPLE_PRODUCTION_USERNAME,
} from '@/lib/salesforce/sample-orgs'
import { DATABASE_FILE_NAME, type OrgOperation, type Storage } from '@/lib/storage'
import { MemoryStorage } from '@/lib/storage/memory'
import { SqliteStorage } from '@/lib/storage/sqlite'

const START = Date.parse('2026-05-04T12:00:00.000Z')
const savedEnv = { source: process.env.OPENDEPLOY_ORG_SOURCE, dataDir: process.env.OPENDEPLOY_DATA_DIR }
const USER = { kind: 'user' } as const

type StorageKind = 'sqlite' | 'memory'

let clock: number
let dataDir: string
let kind: StorageKind
let storage: Storage
/** Survives a restart: it stands for the Salesforce side (Dev Hub, production org). */
let gateway: SampleLifecycleGateway
let orgGateway: SampleOrgGateway
let lock: ProjectLock
let registry: OrgRegistry
let orgs: OrgLifecycleService
let monitor: OrgOperationMonitor
let background: Promise<void>[]

const now = () => clock

function openStorage(): Storage {
  if (kind === 'memory') return new MemoryStorage()
  return new SqliteStorage({ path: path.join(dataDir, DATABASE_FILE_NAME), now: () => new Date(clock) })
}

function closeStorage(): void {
  if (storage instanceof SqliteStorage) storage.close()
}

/** The per-process parts: service, registry, and monitor over the current storage. */
function startProcess(processId: string, options: { sweepOnStart?: boolean } = {}): void {
  registry = createOrgRegistry({ storage: () => storage, gateway: async () => orgGateway, mode: () => 'sample', now })
  orgs = createOrgLifecycleService({
    gateway: async () => gateway,
    storage: () => storage,
    registry: () => registry,
    mode: () => 'sample',
    now,
    dataDir: () => dataDir,
    ownerId: () => processId,
    lock: () => lock,
    background: (task) => void background.push(task),
  })
  monitor = createOrgOperationMonitor({
    storage: () => storage,
    gateway: async () => gateway,
    service: () => orgs,
    registry: () => registry,
    mode: () => 'sample',
    now,
    sweepOnStart: options.sweepOnStart ?? false,
    // The previous process is gone.
    isOwnerAlive: () => false,
    log: () => undefined,
  })
}

async function operation(id: string): Promise<OrgOperation> {
  const op = await storage.orgOperations.get(id)
  if (!op) throw new Error(`no org operation ${id}`)
  return op
}

const isFinal = (op: OrgOperation) => op.status !== 'pending' && op.status !== 'running'

/** Ticks until every operation is final, moving the clock by the largest poll spacing between ticks. */
async function tickUntilFinal(ids: string[], kinds: PolledKind[], maxTicks = 10): Promise<number> {
  const step = Math.max(...kinds.map((k) => POLL_MS[k]))
  for (let ticks = 1; ticks <= maxTicks; ticks++) {
    await monitor.tick()
    const ops = await Promise.all(ids.map(operation))
    if (ops.every(isFinal)) return ticks
    clock += step
  }
  throw new Error(`operations ${ids.join(', ')} did not finish: ${JSON.stringify(await Promise.all(ids.map(operation)))}`)
}

/** The sample Dev Hub, designated and saved as an Environment. */
async function designateHub() {
  await storage.devHubs.set('sample', SAMPLE_DEV_HUB_USERNAME)
  return storage.environments.create({
    username: SAMPLE_DEV_HUB_USERNAME,
    alias: null,
    label: 'Hub',
    orgType: 'production',
    instanceUrl: null,
    mode: 'sample',
  })
}

/** A Local_Project with one Apex class. */
async function addProject() {
  const root = path.join(dataDir, 'feature-app')
  const classes = path.join(root, 'force-app', 'main', 'default', 'classes')
  await mkdir(classes, { recursive: true })
  await writeFile(path.join(classes, 'Greeter.cls'), 'public class Greeter {}')
  await writeFile(path.join(classes, 'Greeter.cls-meta.xml'), '<ApexClass/>')
  return storage.projects.create({ mode: 'sample', label: 'Feature App', root, defaultPackageDir: 'force-app' })
}

function value<T>(result: { ok: true; value: T } | { ok: false; error: unknown }): T {
  if (!result.ok) throw new Error(JSON.stringify(result.error))
  return result.value
}

async function setUp(storageKind: StorageKind): Promise<void> {
  kind = storageKind
  resetSimulatedOrgsForTests()
  clock = START
  background = []
  dataDir = await mkdtemp(path.join(tmpdir(), 'od-org-lifecycle-int-'))
  process.env.OPENDEPLOY_ORG_SOURCE = 'sample'
  process.env.OPENDEPLOY_DATA_DIR = dataDir
  resetConfigForTests()
  storage = openStorage()
  gateway = new SampleLifecycleGateway({ now })
  orgGateway = new SampleOrgGateway({ now, cancellations: createMemoryCancellationStore() })
  lock = createInProcessProjectLock()
  startProcess('owner-a:1')
}

async function tearDown(): Promise<void> {
  monitor.stop()
  await Promise.all(background)
  closeStorage()
  resetSimulatedOrgsForTests()
  for (const [key, saved] of [['OPENDEPLOY_ORG_SOURCE', savedEnv.source], ['OPENDEPLOY_DATA_DIR', savedEnv.dataDir]] as const) {
    if (saved === undefined) delete process.env[key]
    else process.env[key] = saved
  }
  resetConfigForTests()
  await rm(dataDir, { recursive: true, force: true })
}

describe.each<StorageKind>(['sqlite', 'memory'])('org lifecycle in sample mode (%s storage)', (storageKind) => {
  beforeEach(() => setUp(storageKind))
  afterEach(tearDown)

  it('creates a scratch org, saves it as an Environment, pushes the project, and deletion removes the Environment but keeps deployments', async () => {
    const hubEnv = await designateHub()
    const project = await addProject()

    // Create with save-as-Environment and a follow-up push.
    const started = value(
      await orgs.createScratchOrg(
        { alias: 'feature-1', durationDays: 3, saveAsEnvironment: { label: 'Feature 1' }, pushProjectId: project.id },
        USER,
      ),
    )
    expect(started).toMatchObject({ kind: 'scratch_create', status: 'running' })
    expect(await tickUntilFinal([started.id], ['scratch_create'])).toBe(SAMPLE_SCRATCH_READS_TO_ACTIVE)

    const created = await operation(started.id)
    expect(created.status, JSON.stringify(created)).toBe('succeeded')
    expect(created.finishedAt).toEqual(expect.any(String))
    const result = created.result as {
      username: string
      orgId: string
      environmentId: string | null
      environmentError: string | null
      pushOperationId: string | null
      pushError: string | null
    }
    const username = result.username
    expect(username).toMatch(/@opendeploy-scratch\.sample$/)
    expect(findSimulatedOrg(username)).toMatchObject({ alias: 'feature-1', isScratch: true })

    // R6.13: the Managed_Scratch_Org.
    expect(await storage.managedScratchOrgs.list('sample')).toEqual([
      expect.objectContaining({
        username,
        orgId: result.orgId,
        alias: 'feature-1',
        devHubUsername: SAMPLE_DEV_HUB_USERNAME,
        expirationDate: '2026-05-07',
        operationId: started.id,
        deletedAt: null,
      }),
    ])

    // R6.14: the Environment, available against `sf org list`.
    expect(result.environmentError).toBeNull()
    const environmentId = result.environmentId!
    expect(await storage.environments.get(environmentId)).toMatchObject({ username, label: 'Feature 1', orgType: 'scratch', removedAt: null })
    const envs = await registry.listEnvironments({ refresh: true })
    expect(envs.find((env) => env.id === environmentId)?.availability).toMatchObject({ available: true })

    // R6.15: the follow-up push, run in the background of this process.
    expect(result.pushError).toBeNull()
    expect(result.pushOperationId).toEqual(expect.any(String))
    await Promise.all(background)
    const push = await operation(result.pushOperationId!)
    expect(push, JSON.stringify(push)).toMatchObject({ kind: 'push', status: 'succeeded', projectId: project.id })
    expect((push.result as { deployed: unknown[] }).deployed).toEqual([
      expect.objectContaining({ type: 'ApexClass', fullName: 'Greeter', state: 'Created' }),
    ])

    // A deployment to the scratch org's Environment. While it runs, the org cannot be deleted (R7.5).
    const deployment = await storage.deployments.create({
      mode: 'sample',
      name: 'Greeter to Feature 1',
      sourceEnvId: hubEnv.id,
      targetEnvId: environmentId,
      sourceUsername: SAMPLE_DEV_HUB_USERNAME,
      targetUsername: username,
      sourceLabel: 'Hub',
      targetLabel: 'Feature 1',
      targetOrgType: 'scratch',
      selectionHash: 'hash-1',
    })
    expect((await storage.deployments.queue(deployment.id)).ok).toBe(true)
    expect((await storage.deployments.markRunning(deployment.id, new Date(clock).toISOString())).ok).toBe(true)
    const refused = value(await orgs.deleteScratchOrgs(['feature-1'], USER))
    expect(refused).toEqual([expect.objectContaining({ ok: false, error: expect.objectContaining({ code: 'org_busy' }) })])
    expect(findSimulatedOrg(username)).not.toBeNull()
    await storage.deployments.finish(deployment.id, {
      status: 'succeeded',
      finishedAt: new Date(clock).toISOString(),
      steps: [],
      errors: [],
      testFailures: [],
      failureMessage: null,
    })

    // Delete the org.
    clock += 60_000
    const outcomes = value(await orgs.deleteScratchOrgs(['feature-1'], USER))
    expect(outcomes).toEqual([expect.objectContaining({ ok: true, username, method: 'cli', environmentId })])
    expect(findSimulatedOrg(username)).toBeNull()

    // R7.6: the Environment is removed; the row stays, and so does the deployment that references it.
    expect((await storage.environments.get(environmentId))?.removedAt).toEqual(expect.any(String))
    expect((await registry.listEnvironments()).map((env) => env.id)).not.toContain(environmentId)
    expect(await storage.deployments.get(deployment.id)).toMatchObject({
      id: deployment.id,
      status: 'succeeded',
      targetEnvId: environmentId,
      targetUsername: username,
    })
    expect((await storage.deployments.list({ mode: 'sample' })).map((d) => d.id)).toContain(deployment.id)

    // R7.7: the Managed_Scratch_Org is marked deleted.
    const [managed] = await storage.managedScratchOrgs.list('sample')
    expect(managed).toMatchObject({ username, deletedAt: new Date(clock).toISOString() })
  })

  it('creates a sandbox saved as an Environment, refreshes it with re-authorization, and deletes it', async () => {
    const prod = SAMPLE_PRODUCTION_USERNAME
    const sandboxUsername = `${prod}.feature`

    // R10.6 to R10.9: creation, resume, and save-as-Environment.
    const createdOp = value(
      await orgs.createSandbox({
        productionOrg: prod,
        name: 'Feature',
        licenseType: 'DEVELOPER',
        alias: 'feature-sbx',
        saveAsEnvironment: { label: 'Feature Sandbox' },
        confirmed: true,
      }),
    )
    expect(createdOp).toMatchObject({ kind: 'sandbox_create', status: 'running' })
    expect(findSimulatedOrg(sandboxUsername)).toBeNull()
    expect(await tickUntilFinal([createdOp.id], ['sandbox_create'])).toBe(SAMPLE_SANDBOX_READS_TO_COMPLETE)

    const created = await operation(createdOp.id)
    expect(created, JSON.stringify(created)).toMatchObject({ status: 'succeeded', progress: { status: 'Completed', copyProgress: 100 } })
    const createResult = created.result as { username: string; environmentId: string | null; environmentError: string | null }
    // R10.8: `sf org resume sandbox` authorized it.
    expect(createResult.username).toBe(sandboxUsername)
    expect(findSimulatedOrg(sandboxUsername)).toMatchObject({ alias: 'feature-sbx', isSandbox: true, connectedStatus: 'Connected' })
    // R10.9
    expect(createResult.environmentError).toBeNull()
    const environmentId = createResult.environmentId!
    expect(await storage.environments.get(environmentId)).toMatchObject({ username: sandboxUsername, label: 'Feature Sandbox', orgType: 'sandbox' })

    // The creation only marks the stored Sandbox_List stale, and a stale copy is returned while a
    // background refresh runs (org-metadata-cache R2.2, R9.4), so these reads ask for a Refresh.
    const listed = value(await orgs.listSandboxes(prod, { refresh: true }))
    expect(listed.find((row) => row.name === 'Feature')).toMatchObject({ username: sandboxUsername, environmentId })

    // R11.2 to R11.4: refresh. A refresh replaces the sandbox org, so its local authorization goes away
    // until `sf org resume sandbox` runs again.
    clock += 60_000
    const refreshOp = value(await orgs.refreshSandbox({ productionOrg: prod, name: 'Feature', typedName: 'Feature' }))
    expect(refreshOp).toMatchObject({ kind: 'sandbox_refresh', status: 'running' })
    removeSimulatedOrg(sandboxUsername)
    const during = await registry.listEnvironments({ refresh: true })
    expect(during.find((env) => env.id === environmentId)?.availability).toMatchObject({ available: false, reason: 'not_authorized' })

    expect(await tickUntilFinal([refreshOp.id], ['sandbox_refresh'])).toBe(SAMPLE_SANDBOX_READS_TO_COMPLETE)
    const refreshed = await operation(refreshOp.id)
    expect(refreshed, JSON.stringify(refreshed)).toMatchObject({ status: 'succeeded', progress: { status: 'Completed', copyProgress: 100 } })
    // R11.4: authorized again; a refresh saves no new Environment, and the existing one is available again.
    expect(refreshed.result).toMatchObject({ username: sandboxUsername, environmentId: null })
    expect(findSimulatedOrg(sandboxUsername)).toMatchObject({ connectedStatus: 'Connected' })
    const after = await registry.listEnvironments({ refresh: true })
    expect(after.filter((env) => env.username === sandboxUsername)).toEqual([
      expect.objectContaining({ id: environmentId, availability: expect.objectContaining({ available: true }) }),
    ])
    const sandboxes = value(await orgs.listSandboxes(prod, { refresh: true }))
    expect(sandboxes.find((row) => row.name === 'Feature')).toMatchObject({ username: sandboxUsername, environmentId })

    // R11.6, R11.8: deletion removes the Environment and keeps its row.
    clock += 60_000
    const deleteOp = value(await orgs.deleteSandbox({ productionOrg: prod, name: 'Feature', typedName: 'Feature' }))
    await Promise.all(background)
    expect(await operation(deleteOp.id)).toMatchObject({ kind: 'sandbox_delete', status: 'succeeded', result: { environmentId } })
    expect(findSimulatedOrg(sandboxUsername)).toBeNull()
    expect((await storage.environments.get(environmentId))?.removedAt).toEqual(expect.any(String))
    expect(value(await orgs.listSandboxes(prod, { refresh: true })).map((row) => row.name)).not.toContain('Feature')
  })
})

describe.each<StorageKind>(['sqlite', 'memory'])('monitor restart mid-operation (%s storage)', (storageKind) => {
  beforeEach(() => setUp(storageKind))
  afterEach(tearDown)

  it('a new monitor continues scratch creations, sandbox creations, and Test_Runs from the stored ids (R12.5)', async () => {
    await designateHub()
    const scratch = value(await orgs.createScratchOrg({ alias: 'restart-1', saveAsEnvironment: { label: 'Restart 1' } }, USER))
    const sandbox = value(
      await orgs.createSandbox({
        productionOrg: SAMPLE_PRODUCTION_USERNAME,
        name: 'Restart',
        licenseType: 'DEVELOPER',
        saveAsEnvironment: { label: 'Restart Sandbox' },
        confirmed: true,
      }),
    )
    // A Test_Run on a built-in sample sandbox.
    const tests = value(await orgs.startTests({ org: 'sample-qa', level: 'RunLocalTests' }, USER))

    // The first process reads each operation once, then stops.
    await monitor.tick()
    expect((await operation(scratch.id)).progress).toEqual({ status: 'New' })
    expect((await operation(sandbox.id)).progress).toEqual({ status: 'Processing', copyProgress: 30 })
    expect(await operation(tests.id)).toMatchObject({ status: 'running' })
    monitor.stop()

    // Restart: SQLite is reopened from the file; a new service, registry, and monitor run over it.
    clock += POLL_MS.sandbox_create
    if (kind === 'sqlite') {
      closeStorage()
      storage = openStorage()
    }
    startProcess('owner-b:2', { sweepOnStart: true })
    expect(await monitor.sweepInterrupted()).toEqual([])
    for (const op of [scratch, sandbox, tests]) {
      expect(await operation(op.id), op.kind).toMatchObject({ status: 'running', jobRef: op.jobRef })
    }

    const ticks = await tickUntilFinal([scratch.id, sandbox.id, tests.id], ['scratch_create', 'sandbox_create', 'test_run'])
    // One read happened before the restart.
    expect(ticks).toBe(Math.max(SAMPLE_SCRATCH_READS_TO_ACTIVE, SAMPLE_SANDBOX_READS_TO_COMPLETE, SAMPLE_TEST_READS_TO_COMPLETE) - 1)

    const scratchDone = await operation(scratch.id)
    expect(scratchDone, JSON.stringify(scratchDone)).toMatchObject({ status: 'succeeded', result: { environmentError: null } })
    const scratchUsername = (scratchDone.result as { username: string }).username
    expect(await storage.managedScratchOrgs.list('sample')).toEqual([expect.objectContaining({ username: scratchUsername, operationId: scratch.id })])

    const sandboxDone = await operation(sandbox.id)
    expect(sandboxDone, JSON.stringify(sandboxDone)).toMatchObject({
      status: 'succeeded',
      result: { username: `${SAMPLE_PRODUCTION_USERNAME}.restart`, environmentError: null },
    })

    const testsDone = await operation(tests.id)
    expect(testsDone, JSON.stringify(testsDone)).toMatchObject({ status: 'succeeded', result: { failed: 0 } })

    const labels = (await registry.listEnvironments({ refresh: true })).map((env) => [env.label, env.availability.available])
    expect(labels).toEqual(expect.arrayContaining([['Restart 1', true], ['Restart Sandbox', true]]))
  })
})
