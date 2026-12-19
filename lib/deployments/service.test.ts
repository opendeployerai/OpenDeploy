import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { listChanges } from '../changes/finder'
import { setOrgDetailServiceForTests } from '../org-details/service'
import { memoryOrgDetailService } from '../org-details/testing'
import { VALIDATION_CANCELED_MESSAGE } from '../deployment-types'
import { createOrgRegistry } from '../environments/registry'
import { OrgGatewayError, setOrgGatewayForTests, type ChangeListing, type JobInput, type RetrieveResult } from '../salesforce'
import { parseSampleJobId, SAMPLE_RUN_DURATION_MS, SampleOrgGateway } from '../salesforce/sample-gateway'
import { stagingRoot } from '../salesforce/staging'
import { resetStorageForTests, setStorageForTests, type Environment } from '../storage'
import { MemoryStorage } from '../storage/memory'
import { createDeploymentService, type DeploymentService } from './service'
import { selectionHash } from './run-gate'

/** The sample gateway with switches to fail a retrieve or listing, hide changes, and count job starts. */
class TestGateway extends SampleOrgGateway {
  failRetrieve = false
  failListing = false
  hiddenIds = new Set<string>()
  deployStarts: JobInput[] = []
  validationStarts: JobInput[] = []
  cancels: string[] = []
  hiddenOrgs = new Set<string>()
  orgListReads = 0

  override async listOrgs() {
    this.orgListReads++
    return (await super.listOrgs()).filter((org) => !this.hiddenOrgs.has(org.username))
  }

  override async listChanges(org: string, options: { windowDays: number; now: Date }): Promise<ChangeListing> {
    if (this.failListing) {
      throw new OrgGatewayError({ kind: 'command_failed', name: 'INVALID_SESSION_ID', message: 'Session expired' })
    }
    const listing = await super.listChanges(org, options)
    return { ...listing, changes: listing.changes.filter((change) => !this.hiddenIds.has(change.id)) }
  }

  override async retrieve(org: string, changeIds: string[], outputDir: string): Promise<RetrieveResult> {
    if (this.failRetrieve) {
      throw new OrgGatewayError({ kind: 'command_failed', name: 'RetrieveFailed', message: 'Retrieve failed: org is locked' })
    }
    return super.retrieve(org, changeIds, outputDir)
  }

  override async startDeploy(input: JobInput) {
    this.deployStarts.push(input)
    return super.startDeploy(input)
  }

  override async startValidation(input: JobInput) {
    this.validationStarts.push(input)
    return super.startValidation(input)
  }

  override async cancel(input: { targetOrg: string; jobId: string }) {
    this.cancels.push(input.jobId)
    return super.cancel(input)
  }
}

let clockMs: number
const now = () => new Date(clockMs)
let storage: MemoryStorage
let gateway: TestGateway
let dataDir: string
let service: DeploymentService
let dev: Environment
let qa: Environment
let prod: Environment

async function saveEnv(alias: string, label: string, orgType: Environment['orgType']): Promise<Environment> {
  return storage.environments.create({
    username: `${alias}@opendeploy.sample`,
    alias,
    label,
    orgType,
    instanceUrl: null,
    mode: 'sample',
  })
}

/** Creates a deployment from Dev with the first two Dev changes selected and queued. */
async function queuedDeployment(target: Environment, name = 'Release') {
  const created = await service.create({ name, sourceEnvId: dev.id, targetEnvId: target.id })
  if (!created.ok) throw new Error(created.message)
  const { changes } = await listChanges(dev.id, { now })
  const selected = await service.saveSelection(created.deployment.id, [changes[0].id, changes[1].id])
  if (!selected.ok) throw new Error(selected.message)
  const queued = await service.queue(created.deployment.id)
  if (!queued.ok) throw new Error(queued.message)
  return queued.deployment
}

beforeEach(async () => {
  clockMs = Date.parse('2026-05-04T12:00:00.000Z')
  setOrgDetailServiceForTests()
  storage = new MemoryStorage({ now })
  setStorageForTests(storage)
  gateway = new TestGateway({ now: () => clockMs })
  setOrgGatewayForTests(gateway)
  dataDir = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-service-'))
  const registry = createOrgRegistry({
    storage: () => storage,
    gateway: async () => gateway,
    mode: () => 'sample',
    now: () => clockMs,
  })
  service = createDeploymentService({
    storage: () => storage,
    gateway: async () => gateway,
    registry: () => registry,
    mode: () => 'sample',
    now,
    dataDir: () => dataDir,
  })
  dev = await saveEnv('sample-dev', 'Dev', 'sandbox')
  qa = await saveEnv('sample-qa', 'QA', 'sandbox')
  prod = await saveEnv('sample-prod', 'Production', 'production')
})

afterEach(async () => {
  setOrgDetailServiceForTests()
  setOrgGatewayForTests(null)
  resetStorageForTests()
  await rm(dataDir, { recursive: true, force: true })
})

describe('create', () => {
  it('snapshots the environment usernames, labels, and target type (Req 14.1)', async () => {
    const result = await service.create({ name: '  Spring release ', sourceEnvId: dev.id, targetEnvId: prod.id })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.deployment).toMatchObject({
      name: 'Spring release',
      mode: 'sample',
      status: 'draft',
      sourceUsername: dev.username,
      targetUsername: prod.username,
      sourceLabel: 'Dev',
      targetLabel: 'Production',
      targetOrgType: 'production',
      selectionHash: selectionHash([]),
    })
  })

  it('accepts only saved, active environments of the current mode (Req 6.5)', async () => {
    await storage.environments.remove(qa.id)
    expect(await service.create({ name: 'A', sourceEnvId: dev.id, targetEnvId: qa.id })).toMatchObject({
      ok: false,
      reason: 'environment_not_saved',
      side: 'target',
    })
    expect(await service.create({ name: 'A', sourceEnvId: 'missing', targetEnvId: prod.id })).toMatchObject({
      ok: false,
      reason: 'environment_not_saved',
      side: 'source',
    })
    const cliEnv = await storage.environments.create({
      username: 'real@example.com',
      alias: null,
      label: 'Real',
      orgType: 'sandbox',
      instanceUrl: null,
      mode: 'cli',
    })
    expect(await service.create({ name: 'A', sourceEnvId: cliEnv.id, targetEnvId: prod.id })).toMatchObject({
      ok: false,
      reason: 'environment_not_saved',
    })
  })

  it('rejects bad names and identical environments', async () => {
    expect(await service.create({ name: ' ', sourceEnvId: dev.id, targetEnvId: qa.id })).toMatchObject({ reason: 'invalid_name' })
    expect(await service.create({ name: 'x'.repeat(81), sourceEnvId: dev.id, targetEnvId: qa.id })).toMatchObject({ reason: 'invalid_name' })
    expect(await service.create({ name: 'A', sourceEnvId: dev.id, targetEnvId: dev.id })).toMatchObject({ reason: 'same_environment' })
  })
})

describe('saveSelection and queue', () => {
  it('stores resolved changes with their selection hash', async () => {
    const created = await service.create({ name: 'A', sourceEnvId: dev.id, targetEnvId: qa.id })
    if (!created.ok) throw new Error(created.message)
    const { changes } = await listChanges(dev.id, { now })
    const result = await service.saveSelection(created.deployment.id, [changes[1].id, changes[0].id])
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.deployment.changes).toEqual([changes[1], changes[0]])
    expect(result.deployment.selectionHash).toBe(selectionHash([changes[0].id, changes[1].id]))
  })

  it('rejects unknown changes and keeps the selection when the listing fails (Req 7.11)', async () => {
    const created = await service.create({ name: 'A', sourceEnvId: dev.id, targetEnvId: qa.id })
    if (!created.ok) throw new Error(created.message)
    const { changes } = await listChanges(dev.id, { now })
    await service.saveSelection(created.deployment.id, [changes[0].id])

    expect(await service.saveSelection(created.deployment.id, ['ApexClass:Nope'])).toMatchObject({
      ok: false,
      reason: 'unknown_changes',
      ids: ['ApexClass:Nope'],
    })

    // A fresh store: no Stored_Copy of the listing, so the next read goes to the org.
    setOrgDetailServiceForTests(memoryOrgDetailService())
    gateway.failListing = true
    expect(await service.saveSelection(created.deployment.id, [changes[1].id])).toMatchObject({
      ok: false,
      reason: 'listing_failed',
      message: 'Session expired',
    })
    const saved = await storage.deployments.get(created.deployment.id)
    expect(saved?.changes).toEqual([changes[0]])
    expect(saved?.selectionHash).toBe(selectionHash([changes[0].id]))
  })

  it('queues only drafts with changes', async () => {
    const created = await service.create({ name: 'A', sourceEnvId: dev.id, targetEnvId: qa.id })
    if (!created.ok) throw new Error(created.message)
    expect(await service.queue(created.deployment.id)).toMatchObject({ ok: false, reason: 'no_changes' })
    const queued = await queuedDeployment(qa, 'B')
    expect(queued.status).toBe('queued')
    expect(await service.queue(queued.id)).toMatchObject({ ok: false, reason: 'wrong_status', status: 'queued' })
    expect(await service.queue('missing')).toMatchObject({ ok: false, reason: 'not_found' })
  })
})

describe('validate', () => {
  it('runs the four checks, retrieves, and starts a check-only validation (Req 9.1, 9.2, 9.4)', async () => {
    const deployment = await queuedDeployment(qa)
    const result = await service.validate(deployment.id)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.checks.map((check) => [check.id, check.passed])).toEqual([
      ['selection', true],
      ['source', true],
      ['state', true],
      ['target', true],
    ])
    expect(result.deployment.validation).toMatchObject({
      status: 'running',
      testLevel: 'NoTestRun',
      selectionHash: deployment.selectionHash,
    })
    expect(parseSampleJobId(result.deployment.validation.jobId!)?.kind).toBe('validate')
    const dir = path.join(stagingRoot(dataDir), deployment.id, 'validation')
    expect(gateway.validationStarts).toEqual([{ targetOrg: qa.username, sourceDir: dir, testLevel: 'NoTestRun' }])
    expect(existsSync(dir)).toBe(true)
  })

  it('forces RunLocalTests for a production target (Req 9.3)', async () => {
    const deployment = await queuedDeployment(prod)
    const result = await service.validate(deployment.id, { testLevel: 'NoTestRun' })
    expect(result.ok && result.deployment.validation.testLevel).toBe('RunLocalTests')
  })

  it('fails the source check with live data when a selected change is gone', async () => {
    const deployment = await queuedDeployment(qa)
    gateway.hiddenIds.add(deployment.changes[0].id)
    const result = await service.validate(deployment.id)
    expect(result).toMatchObject({ ok: false, reason: 'checks_failed' })
    if (result.ok || result.reason !== 'checks_failed') return
    expect(result.checks.find((check) => check.id === 'source')?.passed).toBe(false)
    expect(gateway.validationStarts).toHaveLength(0)
  })

  it('fails the selection check for an empty selection', async () => {
    const created = await service.create({ name: 'A', sourceEnvId: dev.id, targetEnvId: qa.id })
    if (!created.ok) throw new Error(created.message)
    const result = await service.validate(created.deployment.id)
    expect(result).toMatchObject({ ok: false, reason: 'checks_failed' })
    if (result.ok || result.reason !== 'checks_failed') return
    expect(result.checks.filter((check) => !check.passed).map((check) => check.id)).toEqual(['selection', 'source'])
  })

  it('marks the validation failed when the retrieve fails', async () => {
    const deployment = await queuedDeployment(qa)
    gateway.failRetrieve = true
    const result = await service.validate(deployment.id)
    expect(result).toMatchObject({ ok: false, reason: 'retrieve_failed', message: 'Retrieve failed: org is locked' })
    if (result.ok || result.reason !== 'retrieve_failed') return
    expect(result.deployment.validation.status).toBe('failed')
    expect(result.deployment.validation.errors[0].problem).toBe('Retrieve failed: org is locked')
    expect(gateway.validationStarts).toHaveLength(0)
  })

  it('reads the Org_List from the CLI instead of the fresh Stored_Copy (org-metadata-cache R5.2, R5.3)', async () => {
    const deployment = await queuedDeployment(qa)
    const registry = createOrgRegistry({ storage: () => storage, gateway: async () => gateway, mode: () => 'sample', now: () => clockMs })
    await registry.listOrgs()
    // The org was logged out after the copy was stored; the copy still lists it.
    gateway.hiddenOrgs.add(qa.username)
    const reads = gateway.orgListReads
    expect(await service.validate(deployment.id)).toMatchObject({
      ok: false,
      reason: 'environment_unavailable',
      reasons: ['target_unavailable'],
    })
    expect(gateway.orgListReads).toBe(reads + 1)
    expect(gateway.validationStarts).toHaveLength(0)
    // The live read replaced the Stored_Copy.
    expect((await registry.listOrgs()).orgs.map((o) => o.username)).not.toContain(qa.username)
  })

  it('refuses a deployment whose environment was removed (Req 6.11)', async () => {
    const deployment = await queuedDeployment(qa)
    await storage.environments.remove(qa.id)
    expect(await service.validate(deployment.id)).toMatchObject({
      ok: false,
      reason: 'environment_unavailable',
      reasons: ['target_removed'],
    })
  })
})

describe('start', () => {
  it('retrieves into staging/<id>/source and starts an async deploy on a sandbox (Req 10.1, 10.2)', async () => {
    const deployment = await queuedDeployment(qa)
    const result = await service.start(deployment.id)
    expect(result).toMatchObject({ ok: true, plan: 'deploy' })
    if (!result.ok) return
    const dir = path.join(stagingRoot(dataDir), deployment.id, 'source')
    expect(gateway.deployStarts).toEqual([{ targetOrg: qa.username, sourceDir: dir, testLevel: 'NoTestRun' }])
    expect(result.deployment.status).toBe('running')
    expect(result.deployment.startedAt).toBe(now().toISOString())
    expect(parseSampleJobId(result.deployment.deployJobId!)?.kind).toBe('deploy')
  })

  it('refuses a second run on the same target and names the running deployment (Req 10.11)', async () => {
    const first = await queuedDeployment(qa, 'First')
    const second = await queuedDeployment(qa, 'Second')
    expect((await service.start(first.id)).ok).toBe(true)
    const result = await service.start(second.id)
    expect(result).toMatchObject({
      ok: false,
      reason: 'gate_failed',
      reasons: ['target_busy'],
      runningDeployment: { id: first.id, name: 'First' },
      message: 'Another deployment (First) is running on QA.',
    })
    expect((await storage.deployments.get(second.id))?.status).toBe('queued')
  })

  it('fails the deployment without starting a job when the retrieve fails (Req 10.3)', async () => {
    const deployment = await queuedDeployment(qa)
    gateway.failRetrieve = true
    const result = await service.start(deployment.id)
    expect(result).toMatchObject({ ok: false, reason: 'retrieve_failed', message: 'Retrieve failed: org is locked' })
    const saved = await storage.deployments.get(deployment.id)
    expect(saved).toMatchObject({ status: 'failed', failureMessage: 'Retrieve failed: org is locked', deployJobId: null })
    expect(gateway.deployStarts).toHaveLength(0)
    expect(existsSync(path.join(stagingRoot(dataDir), deployment.id))).toBe(false)
  })

  it('reads the Org_List from the CLI before starting a deploy (org-metadata-cache R5.2)', async () => {
    const deployment = await queuedDeployment(qa)
    const registry = createOrgRegistry({ storage: () => storage, gateway: async () => gateway, mode: () => 'sample', now: () => clockMs })
    await registry.listOrgs()
    gateway.hiddenOrgs.add(dev.username)
    const reads = gateway.orgListReads
    expect(await service.start(deployment.id)).toMatchObject({ ok: false, reason: 'gate_failed', reasons: ['source_unavailable'] })
    expect(gateway.orgListReads).toBe(reads + 1)
    expect(gateway.deployStarts).toHaveLength(0)
    expect((await storage.deployments.get(deployment.id))?.status).toBe('queued')
  })

  it('refuses when an environment was removed (Req 6.11)', async () => {
    const deployment = await queuedDeployment(qa)
    await storage.environments.remove(dev.id)
    expect(await service.start(deployment.id)).toMatchObject({ ok: false, reason: 'gate_failed', reasons: ['source_removed'] })
    expect((await storage.deployments.get(deployment.id))?.status).toBe('queued')
  })

  it('requires a successful validation for production (Req 11.1)', async () => {
    const deployment = await queuedDeployment(prod)
    const result = await service.start(deployment.id, { typedLabel: 'Production' })
    expect(result).toMatchObject({ ok: false, reason: 'gate_failed', reasons: ['validation_required'] })
    expect(gateway.deployStarts).toHaveLength(0)
  })

  it('keeps a production deployment queued when the typed label does not match (Req 11.4, 11.5)', async () => {
    const deployment = await queuedDeployment(prod)
    await service.validate(deployment.id)
    await storage.deployments.finishValidation(deployment.id, {
      status: 'succeeded',
      finishedAt: now().toISOString(),
      quickDeployEligible: false,
      errors: [],
      testFailures: [],
    })
    const result = await service.start(deployment.id, { typedLabel: 'production' })
    expect(result).toMatchObject({ ok: false, reason: 'gate_failed', reasons: ['confirmation_mismatch'] })
    expect((await storage.deployments.get(deployment.id))?.status).toBe('queued')

    const started = await service.start(deployment.id, { typedLabel: 'Production', testLevel: 'NoTestRun' })
    expect(started).toMatchObject({ ok: true, plan: 'deploy' })
    expect(gateway.deployStarts[0].testLevel).toBe('RunLocalTests') // Req 11.2
  })

  it('quick deploys a quick-deploy eligible production validation (Req 11.3)', async () => {
    const deployment = await queuedDeployment(prod)
    const validated = await service.validate(deployment.id)
    if (!validated.ok) throw new Error(validated.message)
    clockMs += SAMPLE_RUN_DURATION_MS
    await storage.deployments.finishValidation(deployment.id, {
      status: 'succeeded',
      finishedAt: now().toISOString(),
      quickDeployEligible: true,
      errors: [],
      testFailures: [],
    })
    const result = await service.start(deployment.id, { typedLabel: 'Production' })
    expect(result).toMatchObject({ ok: true, plan: 'quick' })
    if (!result.ok) return
    expect(parseSampleJobId(result.deployment.deployJobId!)?.kind).toBe('quick')
    expect(gateway.deployStarts).toHaveLength(0)
  })
})

describe('cancel', () => {
  it('requests cancellation and leaves the status to a later report (Req 10.8, 10.9)', async () => {
    const deployment = await queuedDeployment(qa)
    const started = await service.start(deployment.id)
    if (!started.ok) throw new Error(started.message)
    const result = await service.cancel(deployment.id)
    expect(result).toMatchObject({ ok: true, deployment: { status: 'running' } })
    expect(gateway.cancels).toEqual([started.deployment.deployJobId])
    const report = await gateway.report({ targetOrg: qa.username, jobId: started.deployment.deployJobId! })
    expect(report.status).toBe('Canceled')
  })

  it('refuses deployments that are not running', async () => {
    const deployment = await queuedDeployment(qa)
    expect(await service.cancel(deployment.id)).toMatchObject({ ok: false, reason: 'wrong_status', status: 'queued' })
    expect(gateway.cancels).toHaveLength(0)
  })
})

describe('cancelValidation', () => {
  it('cancels the running validation job and stores the validation canceled', async () => {
    const deployment = await queuedDeployment(qa)
    const validated = await service.validate(deployment.id)
    if (!validated.ok) throw new Error(validated.message)
    const jobId = validated.deployment.validation.jobId!

    const result = await service.cancelValidation(deployment.id)
    expect(result).toMatchObject({ ok: true, deployment: { status: 'queued', validation: { status: 'failed', jobId } } })
    if (!result.ok) return
    expect(result.deployment.validation.errors.map((error) => error.problem)).toEqual([VALIDATION_CANCELED_MESSAGE])
    expect(gateway.cancels).toEqual([jobId])
    const report = await gateway.report({ targetOrg: qa.username, jobId })
    expect(report.status).toBe('Canceled')
    expect(existsSync(path.join(stagingRoot(dataDir), deployment.id))).toBe(false)

    // Nothing is running any more.
    expect(await service.cancelValidation(deployment.id)).toMatchObject({ ok: false, reason: 'wrong_status', status: 'queued' })
    expect(gateway.cancels).toEqual([jobId])
  })

  it('refuses when no validation is running, and when the job id is not recorded yet', async () => {
    const deployment = await queuedDeployment(qa)
    expect(await service.cancelValidation(deployment.id)).toMatchObject({ ok: false, reason: 'wrong_status' })
    await storage.deployments.startValidation(deployment.id, { testLevel: 'NoTestRun', selectionHash: deployment.selectionHash })
    expect(await service.cancelValidation(deployment.id)).toMatchObject({ ok: false, reason: 'no_job' })
    expect(await service.cancelValidation('missing')).toMatchObject({ ok: false, reason: 'not_found' })
    expect(gateway.cancels).toHaveLength(0)
  })

  it('leaves the validation running when the org refuses the cancel', async () => {
    const deployment = await queuedDeployment(qa)
    const validated = await service.validate(deployment.id)
    if (!validated.ok) throw new Error(validated.message)
    gateway.cancel = async () => {
      throw new OrgGatewayError({ kind: 'command_failed', name: 'CancelFailed', message: 'org unreachable' })
    }
    expect(await service.cancelValidation(deployment.id)).toMatchObject({ ok: false, reason: 'cli_error', message: 'org unreachable' })
    expect((await storage.deployments.get(deployment.id))?.validation.status).toBe('running')
  })
})
