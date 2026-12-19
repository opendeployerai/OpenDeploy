import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { OrgGatewayError, type DeployReport } from '../salesforce'
import {
  createStorageCancellationStore,
  formatSampleJobId,
  SAMPLE_RUN_DURATION_MS,
  SampleOrgGateway,
} from '../salesforce/sample-gateway'
import { createStagingProject, stagingRoot } from '../salesforce/staging'
import type { Deployment, Environment, OrgDetailKind, SelectedChange, TestLevel } from '../storage'
import { MemoryStorage } from '../storage/memory'
import { createOrgDetailService } from '../org-details/service'
import {
  createJobMonitor,
  MAX_REPORT_FAILURES,
  POLL_INTERVAL_MS,
  startJobMonitor,
  stopJobMonitor,
  type JobMonitorDeps,
} from './job-monitor'

/** The sample gateway, counting report calls, with switches to fail reports or replace them. */
class TestGateway extends SampleOrgGateway {
  reports: string[] = []
  failReports = false
  override_: Partial<DeployReport> | null = null

  override async report(input: { targetOrg: string; jobId: string }): Promise<DeployReport> {
    this.reports.push(input.jobId)
    if (this.failReports) {
      throw new OrgGatewayError({ kind: 'command_failed', name: 'NetworkError', message: `Network down (${this.reports.length})` })
    }
    const report = await super.report(input)
    return this.override_ ? { ...report, ...this.override_ } : report
  }
}

let clockMs: number
let storage: MemoryStorage
let gateway: TestGateway
let dataDir: string
let source: Environment
let sandbox: Environment
let prod: Environment

function deps(overrides: JobMonitorDeps = {}): JobMonitorDeps {
  return {
    storage: () => storage,
    gateway: async () => gateway,
    now: () => clockMs,
    dataDir: () => dataDir,
    log: () => undefined,
    ...overrides,
  }
}

function jobId(kind: 'deploy' | 'validate', tests = 0): string {
  return formatSampleJobId({ kind, startedAt: clockMs, components: 2, tests }, 'abcdef01')
}

async function draft(target: Environment): Promise<Deployment> {
  const deployment = await storage.deployments.create({
    mode: 'sample',
    name: 'Release',
    sourceEnvId: source.id,
    targetEnvId: target.id,
    sourceUsername: source.username,
    targetUsername: target.username,
    sourceLabel: source.label,
    targetLabel: target.label,
    targetOrgType: target.orgType,
    selectionHash: 'hash',
  })
  await createStagingProject(stagingRoot(dataDir), deployment.id)
  return deployment
}

/** A running deployment with a sample Deploy_Job started now. */
async function runningDeployment(target: Environment = sandbox): Promise<Deployment> {
  const deployment = await draft(target)
  await storage.deployments.queue(deployment.id)
  await storage.deployments.markRunning(deployment.id, new Date(clockMs).toISOString())
  await storage.deployments.recordJob(deployment.id, 'deploy', jobId('deploy'))
  return (await storage.deployments.get(deployment.id))!
}

/** A queued deployment with a sample Check_Only_Validation started now. */
async function runningValidation(target: Environment, testLevel: TestLevel = 'NoTestRun'): Promise<Deployment> {
  const deployment = await draft(target)
  await storage.deployments.queue(deployment.id)
  await storage.deployments.startValidation(deployment.id, { testLevel, selectionHash: 'hash' })
  await storage.deployments.recordJob(deployment.id, 'validation', jobId('validate', 4))
  return (await storage.deployments.get(deployment.id))!
}

function stagingDir(id: string): string {
  return path.join(stagingRoot(dataDir), id)
}

beforeEach(async () => {
  clockMs = Date.parse('2026-05-04T12:00:00.000Z')
  storage = new MemoryStorage({ now: () => new Date(clockMs) })
  gateway = new TestGateway({ now: () => clockMs, cancellations: createStorageCancellationStore(() => storage) })
  dataDir = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-monitor-'))
  const env = (alias: string, label: string, orgType: Environment['orgType']) =>
    storage.environments.create({ username: `${alias}@opendeploy.sample`, alias, label, orgType, instanceUrl: null, mode: 'sample' })
  source = await env('sample-dev', 'Dev', 'sandbox')
  sandbox = await env('sample-qa', 'QA', 'sandbox')
  prod = await env('sample-prod', 'Production', 'production')
})

afterEach(async () => {
  stopJobMonitor()
  await rm(dataDir, { recursive: true, force: true })
})

describe('polling interval (Req 10.4)', () => {
  it('reports each job at most once every 5 seconds while ticking every second', async () => {
    const deployment = await runningDeployment()
    const monitor = createJobMonitor(deps())

    for (let second = 0; second < 5; second++) {
      await monitor.tick()
      clockMs += 1000
    }
    // Ticks at 0..4s: only the first is due.
    expect(gateway.reports).toHaveLength(1)

    await monitor.tick() // 5s
    expect(gateway.reports).toHaveLength(2)

    const stored = await storage.deployments.get(deployment.id)
    expect(stored?.status).toBe('running')
    expect(stored?.progress).toHaveLength(4)
    expect(stored?.lastPolledAt).toBe(new Date(clockMs).toISOString())
  })

  it('shares a pass between overlapping ticks', async () => {
    await runningDeployment()
    const monitor = createJobMonitor(deps())
    await Promise.all([monitor.tick(), monitor.tick(), monitor.tick()])
    expect(gateway.reports).toHaveLength(1)
  })
})

describe('restart (Req 10.10)', () => {
  it('a new monitor resumes running jobs from storage and respects the stored poll time', async () => {
    const deployment = await runningDeployment()
    await createJobMonitor(deps()).tick()
    expect(gateway.reports).toHaveLength(1)

    // "Restart": a fresh monitor and gateway, 2 seconds later.
    clockMs += 2000
    gateway = new TestGateway({ now: () => clockMs, cancellations: createStorageCancellationStore(() => storage) })
    const restarted = createJobMonitor(deps())
    await restarted.tick()
    expect(gateway.reports).toHaveLength(0)

    clockMs += 3000
    await restarted.tick()
    expect(gateway.reports).toEqual([deployment.deployJobId])

    clockMs += SAMPLE_RUN_DURATION_MS
    await restarted.tick()
    expect((await storage.deployments.get(deployment.id))?.status).toBe('succeeded')
  })
})

describe('final status (Req 10.6, 10.7, 10.9, 10.12)', () => {
  it('stores success with the finish time and deletes the staging folder', async () => {
    const deployment = await runningDeployment()
    expect(existsSync(stagingDir(deployment.id))).toBe(true)
    clockMs += SAMPLE_RUN_DURATION_MS
    await createJobMonitor(deps()).tick()

    const stored = await storage.deployments.get(deployment.id)
    expect(stored).toMatchObject({ status: 'succeeded', finishedAt: new Date(clockMs).toISOString(), failureMessage: null })
    expect(stored?.progress?.every((step) => step.state === 'done')).toBe(true)
    expect(existsSync(stagingDir(deployment.id))).toBe(false)
  })

  it('stores component errors and test failures when the job fails', async () => {
    const deployment = await runningDeployment()
    gateway.override_ = {
      status: 'Failed',
      numberComponentErrors: 1,
      componentFailures: [{ component: 'Foo', type: 'ApexClass', fileName: 'classes/Foo.cls', line: 3, column: 1, problem: 'Unexpected token' }],
      testFailures: [{ className: 'FooTest', methodName: 'testIt', message: 'Assertion failed', stackTrace: null }],
    }
    await createJobMonitor(deps()).tick()

    const stored = await storage.deployments.get(deployment.id)
    expect(stored?.status).toBe('failed')
    expect(stored?.errors).toEqual([gateway.override_.componentFailures![0]])
    expect(stored?.testFailures).toEqual(gateway.override_.testFailures)
    expect(stored?.failureMessage).toBe('The deployment failed with 1 component error and 1 test failure.')
    expect(stored?.finishedAt).toBe(new Date(clockMs).toISOString())
    expect(existsSync(stagingDir(deployment.id))).toBe(false)
  })

  it('sets canceled only when a report says so', async () => {
    const deployment = await runningDeployment()
    const monitor = createJobMonitor(deps())
    clockMs += 2000
    await gateway.cancel({ targetOrg: deployment.targetUsername, jobId: deployment.deployJobId! })
    await monitor.tick()

    const stored = await storage.deployments.get(deployment.id)
    expect(stored?.status).toBe('canceled')
    expect(stored?.progress?.some((step) => step.state === 'canceled')).toBe(true)
    expect(existsSync(stagingDir(deployment.id))).toBe(false)
  })
})

describe('stored org details after a deployment (org-metadata-cache R9.1, R9.2)', () => {
  const READ_AT = '2026-05-04T11:59:00.000Z'

  function change(id: string): SelectedChange {
    const [type, name] = id.split(':')
    return { id, type, name, modifiedBy: 'Ada', lastModified: READ_AT, kind: 'changed' }
  }

  async function deploymentOf(ids: string[]): Promise<Deployment> {
    const deployment = await draft(sandbox)
    await storage.deployments.saveSelection(deployment.id, ids.map(change), 'hash')
    await storage.deployments.queue(deployment.id)
    await storage.deployments.markRunning(deployment.id, new Date(clockMs).toISOString())
    await storage.deployments.recordJob(deployment.id, 'deploy', jobId('deploy'))
    return (await storage.deployments.get(deployment.id))!
  }

  const rows: [OrgDetailKind, string, string][] = []
  async function store(kind: OrgDetailKind, scope: string, key = '') {
    rows.push([kind, scope, key])
    await storage.orgDetails.put({ mode: 'sample', kind, scope, key, payload: '[]', readAt: READ_AT, staleAt: null })
  }
  const staleAt = async (kind: OrgDetailKind, scope: string, key = '') =>
    (await storage.orgDetails.get('sample', kind, scope, key))?.staleAt ?? null

  function monitorWithDetails() {
    const orgDetails = createOrgDetailService({ store: storage.orgDetails, mode: () => 'sample', now: () => new Date(clockMs) })
    return createJobMonitor(deps({ orgDetails: () => orgDetails }))
  }

  beforeEach(async () => {
    rows.length = 0
    for (const scope of [sandbox.username, source.username]) {
      await store('change_listing', scope, '7')
      await store('change_listing', scope, '30')
      await store('object_list', scope)
      for (const object of ['Account', 'Invoice__c', 'Contact']) await store('object_describe', scope, object)
    }
  })

  it("marks the target's Change_Listing, Object_List, and deployed objects' describes stale on success", async () => {
    await deploymentOf(['CustomField:Account.Tier__c', 'CustomObject:Invoice__c', 'ApexClass:Billing'])
    clockMs += SAMPLE_RUN_DURATION_MS
    await monitorWithDetails().tick()

    const target = sandbox.username
    const stale = new Set([
      `change_listing|${target}|7`,
      `change_listing|${target}|30`,
      `object_list|${target}|`,
      `object_describe|${target}|Account`,
      `object_describe|${target}|Invoice__c`,
    ])
    for (const [kind, scope, key] of rows) {
      const at = await staleAt(kind, scope, key)
      if (stale.has(`${kind}|${scope}|${key}`)) expect(at, `${kind} ${scope} ${key}`).not.toBeNull()
      else expect(at, `${kind} ${scope} ${key}`).toBeNull()
    }
  })

  it('leaves stored details alone when the deployment fails', async () => {
    await deploymentOf(['CustomObject:Invoice__c'])
    gateway.override_ = { status: 'Failed', numberComponentErrors: 1 }
    await monitorWithDetails().tick()

    for (const [kind, scope, key] of rows) expect(await staleAt(kind, scope, key)).toBeNull()
  })

  it('still records the success when the store cannot be written', async () => {
    const deployment = await deploymentOf(['CustomObject:Invoice__c'])
    clockMs += SAMPLE_RUN_DURATION_MS
    const broken = createOrgDetailService({
      store: Object.assign(Object.create(storage.orgDetails) as typeof storage.orgDetails, {
        markStale: async () => {
          throw new Error('disk full')
        },
      }),
      mode: () => 'sample',
    })
    await createJobMonitor(deps({ orgDetails: () => broken })).tick()
    expect((await storage.deployments.get(deployment.id))?.status).toBe('succeeded')
  })
})

describe('validation (Req 9.7)', () => {
  it('stores the result and makes a successful production validation quick-deploy eligible', async () => {
    const deployment = await runningValidation(prod, 'RunLocalTests')
    clockMs += SAMPLE_RUN_DURATION_MS
    await createJobMonitor(deps()).tick()

    const stored = await storage.deployments.get(deployment.id)
    expect(stored?.status).toBe('queued')
    expect(stored?.validation).toMatchObject({
      status: 'succeeded',
      jobId: deployment.validation.jobId,
      testLevel: 'RunLocalTests',
      quickDeployEligible: true,
      finishedAt: new Date(clockMs).toISOString(),
      errors: [],
      testFailures: [],
    })
    expect(existsSync(stagingDir(deployment.id))).toBe(false)
  })

  it('does not make a sandbox validation quick-deploy eligible', async () => {
    const deployment = await runningValidation(sandbox)
    clockMs += SAMPLE_RUN_DURATION_MS
    await createJobMonitor(deps()).tick()
    expect((await storage.deployments.get(deployment.id))?.validation).toMatchObject({
      status: 'succeeded',
      quickDeployEligible: false,
    })
  })

  it('records a failed validation with its errors', async () => {
    const deployment = await runningValidation(prod, 'RunLocalTests')
    gateway.override_ = {
      status: 'Failed',
      testFailures: [{ className: 'FooTest', methodName: 'testIt', message: 'Boom', stackTrace: 'line 1' }],
    }
    await createJobMonitor(deps()).tick()
    expect((await storage.deployments.get(deployment.id))?.validation).toMatchObject({
      status: 'failed',
      quickDeployEligible: false,
      testFailures: [{ className: 'FooTest', methodName: 'testIt', message: 'Boom', stackTrace: 'line 1' }],
    })
  })

  it('keeps the staging folder while the deployment itself is running', async () => {
    const deployment = await runningValidation(sandbox)
    await storage.deployments.markRunning(deployment.id, new Date(clockMs).toISOString())
    clockMs += SAMPLE_RUN_DURATION_MS
    await createJobMonitor(deps()).tick()

    const stored = await storage.deployments.get(deployment.id)
    expect(stored?.validation.status).toBe('succeeded')
    expect(stored?.status).toBe('running')
    expect(existsSync(stagingDir(deployment.id))).toBe(true)
  })
})

describe('report failures', () => {
  it('backs off and marks the deployment failed with the last error after 10 consecutive failures', async () => {
    const deployment = await runningDeployment()
    gateway.failReports = true
    const monitor = createJobMonitor(deps())

    // Tick every second for 10 minutes; backoff keeps the number of reports small.
    for (let second = 0; second < 600 && gateway.reports.length < MAX_REPORT_FAILURES; second++) {
      await monitor.tick()
      clockMs += 1000
    }
    expect(gateway.reports).toHaveLength(MAX_REPORT_FAILURES)

    const stored = await storage.deployments.get(deployment.id)
    expect(stored?.status).toBe('failed')
    expect(stored?.failureMessage).toBe(`Network down (${MAX_REPORT_FAILURES})`)
    expect(stored?.progress?.some((step) => step.state === 'failed')).toBe(true)
    expect(existsSync(stagingDir(deployment.id))).toBe(false)

    await monitor.tick()
    expect(gateway.reports).toHaveLength(MAX_REPORT_FAILURES)
  })

  it('waits longer after each failure and resets after a success', async () => {
    const deployment = await runningDeployment()
    gateway.failReports = true
    const monitor = createJobMonitor(deps())

    await monitor.tick() // failure 1 at 0s, next at 5s
    clockMs += POLL_INTERVAL_MS
    await monitor.tick() // failure 2 at 5s, next at 15s
    clockMs += POLL_INTERVAL_MS
    await monitor.tick() // 10s: not due
    expect(gateway.reports).toHaveLength(2)

    gateway.failReports = false
    clockMs += POLL_INTERVAL_MS
    await monitor.tick() // 15s: succeeds; the 6-second sample job has finished
    expect(gateway.reports).toHaveLength(3)
    expect((await storage.deployments.get(deployment.id))?.status).toBe('succeeded')
  })

  it('marks a validation failed with the last error after 10 consecutive failures', async () => {
    const deployment = await runningValidation(sandbox)
    gateway.failReports = true
    const monitor = createJobMonitor(deps({ backoffMs: () => POLL_INTERVAL_MS }))
    for (let attempt = 0; attempt < MAX_REPORT_FAILURES; attempt++) {
      await monitor.tick()
      clockMs += POLL_INTERVAL_MS
    }
    const stored = await storage.deployments.get(deployment.id)
    expect(stored?.validation.status).toBe('failed')
    expect(stored?.validation.errors.map((error) => error.problem)).toEqual([`Network down (${MAX_REPORT_FAILURES})`])
    expect(stored?.status).toBe('queued')
  })
})

describe('process-wide monitor', () => {
  it('starts one timer however often it is started, and stops it', () => {
    const timers: unknown[] = []
    const cleared: unknown[] = []
    const timerDeps = deps({
      setInterval: (_callback, ms) => {
        const handle = { ms }
        timers.push(handle)
        return handle
      },
      clearInterval: (handle) => cleared.push(handle),
    })
    const first = startJobMonitor(timerDeps)
    const second = startJobMonitor(timerDeps)
    expect(second).toBe(first)
    expect(timers).toEqual([{ ms: 1000 }])
    expect(first.running).toBe(true)

    stopJobMonitor()
    expect(cleared).toEqual(timers)
    expect(first.running).toBe(false)
  })
})
