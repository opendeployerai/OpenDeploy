import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createOrgRegistry } from '../environments/registry'
import { createInProcessProjectLock, type ProjectLock } from '../projects/lock'
import { OrgGatewayError, type AuthorizedOrg } from '../salesforce/gateway'
import { createMemoryCancellationStore, SampleOrgGateway } from '../salesforce/sample-gateway'
import { putSimulatedOrg, resetSimulatedOrgsForTests } from '../salesforce/sample-orgs'
import { MemoryStorage } from '../storage/memory'
import type { PullResult, PushPullInput, PushResult, TestRunInput } from './gateway'
import { SampleLifecycleGateway } from './sample-gateway'
import { createOrgLifecycleService, type OrgLifecycleService } from './service'

const START = Date.parse('2026-05-04T12:00:00.000Z')
const USER = { kind: 'user' } as const
const SCRATCH = 'feature-one@opendeploy-scratch.sample'
const SANDBOX = 'sample-qa@opendeploy.sample'

/** The sample gateway, recording push, pull, and test calls, with scripted outcomes. */
class RecordingGateway extends SampleLifecycleGateway {
  pushes: PushPullInput[] = []
  pulls: PushPullInput[] = []
  tests: TestRunInput[] = []
  /** Outcomes returned, in order, before falling back to the sample behavior. */
  pushOutcomes: PushResult[] = []
  pullOutcomes: (PullResult | Error)[] = []
  failTests = false
  /** When set, push and pull wait for this promise before answering. */
  gate: Promise<void> | null = null

  override async push(input: PushPullInput): Promise<PushResult> {
    this.pushes.push(input)
    if (this.gate) await this.gate
    return this.pushOutcomes.shift() ?? super.push(input)
  }

  override async pull(input: PushPullInput): Promise<PullResult> {
    this.pulls.push(input)
    if (this.gate) await this.gate
    const next = this.pullOutcomes.shift()
    if (next instanceof Error) throw next
    return next ?? super.pull(input)
  }

  override async startTests(input: TestRunInput): Promise<{ testRunId: string }> {
    this.tests.push(input)
    if (this.failTests) {
      throw new OrgGatewayError({ kind: 'command_failed', name: 'TestRunFailed', message: 'No such test class: Missing' })
    }
    return super.startTests(input)
  }
}

let clock: number
let dataDir: string
let storage: MemoryStorage
let gateway: RecordingGateway
let lock: ProjectLock
let tasks: Promise<void>[]
let service: OrgLifecycleService

beforeEach(async () => {
  resetSimulatedOrgsForTests()
  clock = START
  dataDir = await mkdtemp(path.join(tmpdir(), 'od-source-'))
  storage = new MemoryStorage()
  lock = createInProcessProjectLock()
  tasks = []
  gateway = new RecordingGateway({ now: () => clock })
  const orgGateway = new SampleOrgGateway({ now: () => clock, cancellations: createMemoryCancellationStore() })
  const registry = createOrgRegistry({
    storage: () => storage,
    gateway: async () => orgGateway,
    mode: () => 'sample',
    now: () => clock,
  })
  service = createOrgLifecycleService({
    gateway: async () => gateway,
    storage: () => storage,
    registry: () => registry,
    mode: () => 'sample',
    now: () => clock,
    dataDir: () => dataDir,
    ownerId: () => 'owner-test:1',
    lock: () => lock,
    background: (task) => tasks.push(task),
  })
  putSimulatedOrg(scratchOrg(SCRATCH, { alias: 'feature' }))
})

afterEach(async () => {
  resetSimulatedOrgsForTests()
  await rm(dataDir, { recursive: true, force: true })
})

function scratchOrg(username: string, extra: Partial<AuthorizedOrg> = {}): AuthorizedOrg {
  return {
    username,
    alias: null,
    orgId: '00D0000000SCRATCHA',
    instanceUrl: null,
    isSandbox: false,
    isScratch: true,
    connectedStatus: 'Connected',
    isDevHub: false,
    isExpired: false,
    expirationDate: '2026-05-11',
    ...extra,
  }
}

async function registerProject() {
  const root = path.join(dataDir, `project-${Math.random().toString(36).slice(2)}`)
  const classes = path.join(root, 'force-app', 'main', 'default', 'classes')
  await mkdir(classes, { recursive: true })
  await writeFile(path.join(classes, 'Greeter.cls'), 'public class Greeter {}')
  await writeFile(path.join(classes, 'Greeter.cls-meta.xml'), '<ApexClass/>')
  return storage.projects.create({ mode: 'sample', label: path.basename(root), root, defaultPackageDir: 'force-app' })
}

async function settle() {
  await Promise.all(tasks)
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => (resolve = r))
  return { promise, resolve }
}

const CONFLICT = { type: 'ApexClass', fullName: 'Greeter', filePath: 'force-app/main/default/classes/Greeter.cls' }

describe('push and pull: checks', () => {
  it('offers push and pull only for scratch orgs (R8.1)', async () => {
    const project = await registerProject()
    for (const run of [
      () => service.push({ projectId: project.id, org: 'sample-qa' }, USER),
      () => service.pull({ projectId: project.id, org: 'sample-qa' }),
    ]) {
      const result = await run()
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.error.code).toBe('not_scratch_org')
    }
    expect(gateway.pushes).toEqual([])
    expect(gateway.pulls).toEqual([])
    expect(await storage.orgOperations.list('sample')).toEqual([])
  })

  it('refuses an unregistered project and an unknown org', async () => {
    const project = await registerProject()
    const noProject = await service.push({ projectId: 'missing', org: SCRATCH }, USER)
    expect(noProject.ok ? null : noProject.error.code).toBe('unknown_project')
    const noOrg = await service.push({ projectId: project.id, org: 'nobody@example.com' }, USER)
    expect(noOrg.ok ? null : noOrg.error.code).toBe('unknown_org')
  })

  it('refuses while the Project_Lock is held and names its holder (R8.8)', async () => {
    const project = await registerProject()
    const held = await lock.acquire(project.id, 'git.commit')
    const result = await service.push({ projectId: project.id, org: SCRATCH }, USER)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.code).toBe('project_busy')
      expect(result.error.message).toContain('git.commit')
      expect(result.error.heldBy?.operation).toBe('git.commit')
    }
    expect(gateway.pushes).toEqual([])
    expect(await storage.orgOperations.list('sample')).toEqual([])
    if (held.ok) await held.release()
  })

  it('refuses while another Org_Operation uses the scratch org and leaves the lock free (R12.4)', async () => {
    const project = await registerProject()
    const running = await service.startTests({ org: SCRATCH, level: 'RunLocalTests' }, USER)
    expect(running.ok).toBe(true)
    const result = await service.push({ projectId: project.id, org: 'feature' }, USER)
    expect(result.ok ? null : result.error.code).toBe('org_busy')
    expect(await lock.holder(project.id)).toBeNull()
  })
})

describe('push', () => {
  it('runs in the background in the Project_Root, holding the Project_Lock until it ends (R8.2, R8.3, R8.9)', async () => {
    const project = await registerProject()
    const gate = deferred()
    gateway.gate = gate.promise
    const result = await service.push({ projectId: project.id, org: 'feature' }, USER)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value).toMatchObject({
      kind: 'push',
      status: 'running',
      targetKey: `org:${SCRATCH}`,
      targetLabel: 'feature',
      projectId: project.id,
      ownerId: 'owner-test:1',
      params: { projectId: project.id, org: SCRATCH, ignoreConflicts: false },
    })
    expect(await lock.holder(project.id)).toMatchObject({ operation: 'scratch push feature' })

    gate.resolve()
    await settle()
    expect(gateway.pushes).toEqual([{ org: SCRATCH, projectRoot: project.root, ignoreConflicts: false }])
    const done = await storage.orgOperations.get(result.value.id)
    expect(done?.status).toBe('succeeded')
    expect(done?.finishedAt).not.toBeNull()
    expect(done?.result).toEqual({
      deployed: [
        { type: 'ApexClass', fullName: 'Greeter', filePath: 'force-app/main/default/classes/Greeter.cls-meta.xml', state: 'Created' },
      ],
    })
    expect(await lock.holder(project.id)).toBeNull()
  })

  it('fails with the conflicts and reruns with --ignore-conflicts on request (R8.6, R8.7)', async () => {
    const project = await registerProject()
    gateway.pushOutcomes.push({ ok: false, conflicts: [CONFLICT] })
    const first = await service.push({ projectId: project.id, org: SCRATCH }, USER)
    await settle()
    expect(first.ok).toBe(true)
    if (!first.ok) return
    const failed = await storage.orgOperations.get(first.value.id)
    expect(failed?.status).toBe('failed')
    expect(failed?.result).toEqual({ conflicts: [CONFLICT] })
    expect(failed?.errorMessage).toContain('ignoring conflicts')

    const rerun = await service.push({ projectId: project.id, org: SCRATCH, ignoreConflicts: true }, USER)
    await settle()
    expect(rerun.ok).toBe(true)
    if (!rerun.ok) return
    expect(gateway.pushes.map((p) => p.ignoreConflicts)).toEqual([false, true])
    expect((await storage.orgOperations.get(rerun.value.id))?.status).toBe('succeeded')
  })

  it('stores each component error (R8.3)', async () => {
    const project = await registerProject()
    const error = {
      component: 'Greeter',
      type: 'ApexClass',
      fileName: 'force-app/main/default/classes/Greeter.cls',
      line: 3,
      column: 1,
      problem: 'Unexpected token',
    }
    gateway.pushOutcomes.push({ ok: false, errors: [error] })
    const result = await service.push({ projectId: project.id, org: SCRATCH }, { kind: 'agent', sessionId: 's1' })
    await settle()
    if (!result.ok) throw new Error(result.error.message)
    const done = await storage.orgOperations.get(result.value.id)
    expect(done).toMatchObject({ status: 'failed', actor: 'agent', result: { errors: [error] } })
    expect(done?.params).toMatchObject({ agentSessionId: 's1' })
    expect(done?.errorMessage).toContain('1 component error')
  })
})

describe('pull', () => {
  it('stores the retrieved files relative to the Project_Root (R8.4, R8.5)', async () => {
    const project = await registerProject()
    const files = [{ filePath: 'force-app/main/default/classes/Greeter.cls', type: 'ApexClass', fullName: 'Greeter' }]
    gateway.pullOutcomes.push({ ok: true, files })
    const result = await service.pull({ projectId: project.id, org: SCRATCH })
    expect(result.ok && result.value).toMatchObject({ kind: 'pull', status: 'running', actor: 'user' })
    expect(await lock.holder(project.id)).toMatchObject({ operation: 'scratch pull feature' })
    await settle()
    if (!result.ok) return
    expect(gateway.pulls).toEqual([{ org: SCRATCH, projectRoot: project.root, ignoreConflicts: false }])
    expect(await storage.orgOperations.get(result.value.id)).toMatchObject({ status: 'succeeded', result: { files } })
  })

  it('fails with the conflicts or the CLI message, and always releases the lock (R8.6, R8.9)', async () => {
    const project = await registerProject()
    gateway.pullOutcomes.push(
      { ok: false, conflicts: [CONFLICT] },
      new OrgGatewayError({ kind: 'command_failed', name: 'RetrieveFailed', message: 'The retrieve failed.' }),
    )
    const conflicted = await service.pull({ projectId: project.id, org: SCRATCH })
    await settle()
    const thrown = await service.pull({ projectId: project.id, org: SCRATCH })
    await settle()
    if (!conflicted.ok || !thrown.ok) throw new Error('expected both pulls to start')
    expect(await storage.orgOperations.get(conflicted.value.id)).toMatchObject({
      status: 'failed',
      result: { conflicts: [CONFLICT] },
    })
    expect(await storage.orgOperations.get(thrown.value.id)).toMatchObject({
      status: 'failed',
      errorMessage: 'The retrieve failed.',
    })
    expect(await lock.holder(project.id)).toBeNull()
  })
})

describe('startTests', () => {
  it('offers Test_Runs only for scratch orgs and sandboxes (R9.1)', async () => {
    const result = await service.startTests({ org: 'sample-prod', level: 'RunLocalTests' }, USER)
    expect(result.ok ? null : result.error.code).toBe('not_test_org')
    expect(gateway.tests).toEqual([])
  })

  it('requires RunLocalTests or valid class names (R9.2, R9.3)', async () => {
    const cases = [
      {},
      { level: 'RunLocalTests' as const, classNames: ['GreeterTest'] },
      { classNames: [] },
      { classNames: ['GreeterTest', '1Bad'] },
      { classNames: ['Has Space'] },
      { level: 'RunAllTests' as unknown as 'RunLocalTests' },
    ]
    for (const input of cases) {
      const result = await service.startTests({ org: SANDBOX, ...input }, USER)
      expect(result.ok ? null : result.error.code).toBe('invalid_class_name')
    }
    expect(gateway.tests).toEqual([])
    expect(await storage.orgOperations.list('sample')).toEqual([])
  })

  it('starts the run without waiting and stores the test run id (R9.4)', async () => {
    const result = await service.startTests({ org: 'sample-qa', classNames: ['GreeterTest', 'Other_Test'] }, USER)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(gateway.tests).toEqual([{ org: SANDBOX, classNames: ['GreeterTest', 'Other_Test'] }])
    expect(result.value).toMatchObject({
      kind: 'test_run',
      status: 'running',
      targetKey: `org:${SANDBOX}`,
      targetLabel: 'sample-qa',
      params: { org: SANDBOX, level: null, classNames: ['GreeterTest', 'Other_Test'] },
    })
    expect(result.value.jobRef).toMatch(/^707/)

    const local = await service.startTests({ org: SCRATCH, level: 'RunLocalTests' }, USER)
    expect(local.ok && local.value.params).toMatchObject({ level: 'RunLocalTests', classNames: null })
  })

  it('fails the operation with the CLI message when the run cannot start', async () => {
    gateway.failTests = true
    const result = await service.startTests({ org: SCRATCH, level: 'RunLocalTests' }, USER)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe('cli_error')
    const stored = await storage.orgOperations.get(result.error.operationId ?? '')
    expect(stored).toMatchObject({ status: 'failed', errorMessage: 'No such test class: Missing' })
  })
})
