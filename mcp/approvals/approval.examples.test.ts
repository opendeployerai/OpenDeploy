/**
 * Task 6.17: examples of the approval flow end to end (R7.10 to R7.13, R28.5).
 *
 * MemoryStorage, SampleOrgGateway, a fake clock, the real deployment service,
 * Job_Monitor and Project_Registry, and the real PromotionRunner for the
 * promotion's run. The selection change is a real on-disk edit of a file a
 * project-source deployment selected (R6.4). Promotions are stored directly at
 * `awaiting_confirmation` with a running Pipeline_Run, so no Git repository is
 * needed; the Promotion_Branch head is read from a fixed value.
 */
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { setApprovalRecheckHook } from '../../lib/approvals/hooks'
import { listChanges } from '../../lib/changes/finder'
import { setOrgDetailServiceForTests } from '../../lib/org-details/service'
import { createJobMonitor } from '../../lib/deployments/job-monitor'
import { createDeploymentService, type DeploymentService } from '../../lib/deployments/service'
import { createOrgRegistry } from '../../lib/environments/registry'
import { createPromotionRunner, type PromotionRunner } from '../../lib/pipeline/promotion-runner'
import { createRunRecorder } from '../../lib/pipeline/runs'
import { createWorktreeManager } from '../../lib/pipeline/worktree'
import { createInProcessProjectLock } from '../../lib/projects/lock'
import { createProjectRegistry } from '../../lib/projects/registry'
import type { LocalProject } from '../../lib/projects/types'
import { setOrgGatewayForTests } from '../../lib/salesforce'
import { SAMPLE_RUN_DURATION_MS, SampleOrgGateway } from '../../lib/salesforce/sample-gateway'
import { resetStorageForTests, setStorageForTests, type Environment } from '../../lib/storage'
import { MemoryStorage } from '../../lib/storage/memory'
import { createBindingCapture } from './binding'
import { installApprovalRecheckHook } from './recheck-hook'
import {
  APPROVAL_TTL_MS,
  createApprovalService,
  EXPIRED_RUN_REASON,
  REJECTED_RUN_REASON,
  type ApprovalService,
} from './service'

const CLIENT = { name: 'claude-code', version: '1.2.3' }
const BRANCH_HEAD = 'c'.repeat(40)

let clockMs: number
const now = () => new Date(clockMs)
let storage: MemoryStorage
let gateway: SampleOrgGateway
let dataDir: string
let projectDir: string
let deployments: DeploymentService
let promotions: PromotionRunner
let approvals: ApprovalService
let dev: Environment
let prod: Environment
let project: LocalProject
/** Two Dev changes (an ApexClass or Flow) whose files are in the project. */
let projectChangeIds: string[]

async function saveEnv(alias: string, label: string, orgType: Environment['orgType']): Promise<Environment> {
  return storage.environments.create({ username: `${alias}@opendeploy.sample`, alias, label, orgType, instanceUrl: null, mode: 'sample' })
}

/** The file of an ApexClass or Flow change inside the project. */
function changeFile(changeId: string): string {
  const [type, name] = changeId.split(':')
  const [folder, ext] = type === 'ApexClass' ? ['classes', 'cls'] : ['flows', 'flow-meta.xml']
  return path.join(projectDir, 'force-app', 'main', 'default', folder, `${name}.${ext}`)
}

/** Validates through the service and lets the Job_Monitor record the success. */
async function validate(id: string): Promise<void> {
  const started = await deployments.validate(id)
  if (!started.ok) throw new Error(started.message)
  clockMs += SAMPLE_RUN_DURATION_MS
  await createJobMonitor({ storage: () => storage, gateway: async () => gateway, now: () => clockMs, dataDir: () => dataDir }).tick()
  const stored = await storage.deployments.get(id)
  if (stored?.validation.status !== 'succeeded') throw new Error(`validation is ${stored?.validation.status}`)
}

/** A queued, validated Dev -> Production deployment with two org changes selected. */
async function validatedOrgDeployment(name = 'Release'): Promise<string> {
  const created = await deployments.create({ name, sourceEnvId: dev.id, targetEnvId: prod.id })
  if (!created.ok) throw new Error(created.message)
  const { changes } = await listChanges(dev.id, { now })
  const selected = await deployments.saveSelection(created.deployment.id, [changes[0].id, changes[1].id])
  if (!selected.ok) throw new Error(selected.message)
  const queued = await deployments.queue(created.deployment.id)
  if (!queued.ok) throw new Error(queued.message)
  await validate(created.deployment.id)
  return created.deployment.id
}

/** A queued, validated deployment from the Local_Project to Production. */
async function validatedProjectDeployment(): Promise<string> {
  const created = await deployments.create({ name: 'From project', targetEnvId: prod.id, source: { kind: 'project', projectId: project.id } })
  if (!created.ok) throw new Error(created.message)
  const selected = await deployments.saveSelection(created.deployment.id, projectChangeIds)
  if (!selected.ok) throw new Error(selected.message)
  const queued = await deployments.queue(created.deployment.id)
  if (!queued.ok) throw new Error(queued.message)
  await validate(created.deployment.id)
  return created.deployment.id
}

async function requestDeployment(deploymentId: string): Promise<string> {
  const result = await approvals.request({ kind: 'deployment', deploymentId, client: CLIENT, agentJobId: null })
  if (!result.ok) throw new Error(result.reason)
  expect(result.request.status).toBe('pending')
  return result.request.id
}

/**
 * A promotion into the Production stage waiting at `awaiting_confirmation`
 * with a running Pipeline_Run, bound to a validated deployment, and its
 * pending Approval_Request.
 */
async function pendingPromotion(): Promise<{ deploymentId: string; promotionId: string; runId: string; requestId: string }> {
  const deploymentId = await validatedOrgDeployment('Promotion P0001')
  const pipeline = await storage.pipelines.save({
    projectId: project.id,
    mainBranch: 'main',
    stages: [
      { environmentId: dev.id, envBranch: 'dev' },
      { environmentId: prod.id, envBranch: 'prod' },
    ],
  })
  const created = await storage.promotions.create({
    projectId: project.id,
    sourceStageId: pipeline.stages[0].id,
    destStageId: pipeline.stages[1].id,
    storyIds: ['US-0001'],
    isBackPromotion: false,
    destEnvBranch: 'prod',
  })
  const runs = createRunRecorder({ storage: () => storage, now })
  const run = await runs.start(created)
  await runs.recordDeployment(run.id, deploymentId)
  await storage.promotions.setState(project.id, created.id, 'awaiting_confirmation', { deploymentId })

  const result = await approvals.request({
    kind: 'promotion',
    deploymentId,
    promotion: { projectId: project.id, promotionId: created.id },
    client: CLIENT,
    agentJobId: null,
  })
  if (!result.ok) throw new Error(result.reason)
  expect(result.request).toMatchObject({ status: 'pending', binding: { promotion: { branchCommit: BRANCH_HEAD } } })
  return { deploymentId, promotionId: created.id, runId: run.id, requestId: result.request.id }
}

/** The run's status and the message of its final log line. */
async function runOutcome(runId: string): Promise<{ status: string | undefined; finish: string | undefined }> {
  const detail = await createRunRecorder({ storage: () => storage }).detail(project.id, runId)
  return { status: detail?.run.status, finish: detail?.logs.findLast((line) => line.step === 'finish')?.message }
}

beforeEach(async () => {
  clockMs = Date.parse('2026-05-04T12:00:00.000Z')
  setOrgDetailServiceForTests()
  storage = new MemoryStorage({ now })
  setStorageForTests(storage)
  gateway = new SampleOrgGateway({ now: () => clockMs })
  setOrgGatewayForTests(gateway)
  dataDir = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-approval-examples-'))
  projectDir = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-approval-project-'))

  const orgs = createOrgRegistry({ storage: () => storage, gateway: async () => gateway, mode: () => 'sample', now: () => clockMs })
  const projects = createProjectRegistry({ storage: () => storage, mode: () => 'sample', dataDir: () => dataDir })
  deployments = createDeploymentService({
    storage: () => storage,
    gateway: async () => gateway,
    registry: () => orgs,
    mode: () => 'sample',
    now,
    dataDir: () => dataDir,
    projects: () => projects,
  })
  const lock = createInProcessProjectLock()
  promotions = createPromotionRunner({
    storage: () => storage,
    lock: () => lock,
    worktrees: () => createWorktreeManager({ storage: () => storage, dataDir: () => dataDir }),
    runs: () => createRunRecorder({ storage: () => storage, now }),
    deployments: () => deployments,
    gateway: async () => gateway,
  })
  const capture = createBindingCapture({
    getDeployment: (id) => storage.deployments.get(id),
    currentSelectionHash: (id) => deployments.currentSelectionHash(id),
    getPromotion: (projectId, id) => storage.promotions.get(projectId, id),
    readPromotionHead: async () => BRANCH_HEAD,
  })
  approvals = createApprovalService({
    storage: () => storage,
    now: () => clockMs,
    capture,
    runner: {
      startDeployment: (id, options) => deployments.start(id, options),
      confirmPromotion: (projectId, promotionId, typedLabel) => promotions.confirm(projectId, promotionId, typedLabel),
      failRun: (projectId, promotionId, reason) => promotions.failRun(projectId, promotionId, reason),
    },
  })
  installApprovalRecheckHook(approvals)

  dev = await saveEnv('sample-dev', 'Dev', 'sandbox')
  prod = await saveEnv('sample-prod', 'Production', 'production')

  // A DX project holding two Dev changes, laid out the way a retrieve writes them.
  await writeFile(
    path.join(projectDir, 'sfdx-project.json'),
    JSON.stringify({ packageDirectories: [{ path: 'force-app', default: true }], sourceApiVersion: '62.0' }),
  )
  const { changes } = await listChanges(dev.id, { now })
  projectChangeIds = changes
    .filter((change) => change.kind !== 'deleted' && (change.type === 'ApexClass' || change.type === 'Flow'))
    .slice(0, 2)
    .map((change) => change.id)
  expect(projectChangeIds).toHaveLength(2)
  await new SampleOrgGateway().retrieve('sample-dev', projectChangeIds, path.join(projectDir, 'force-app'))
  const registered = await projects.register({ root: projectDir, label: 'Alpha' })
  if (!registered.ok) throw new Error(registered.message)
  project = registered.project
})

afterEach(async () => {
  setApprovalRecheckHook(null)
  setOrgDetailServiceForTests()
  setOrgGatewayForTests(null)
  resetStorageForTests()
  await rm(dataDir, { recursive: true, force: true })
  await rm(projectDir, { recursive: true, force: true })
})

describe('approval examples', () => {
  it('a selection change after the request marks it invalidated (R7.12, R28.5)', async () => {
    const id = await validatedProjectDeployment()
    const requestId = await requestDeployment(id)

    // Editing a selected file changes the Selection_Hash of a project source (R6.4).
    await appendFile(changeFile(projectChangeIds[0]), '\n// edited after the request\n')

    expect(await approvals.get(requestId)).toMatchObject({ status: 'invalidated', invalidatedBy: 'selection' })
    expect(await approvals.approve(requestId, 'Production', { kind: 'ui' })).toEqual({
      ok: false,
      reason: 'invalidated',
      invalidatedBy: 'selection',
    })
    expect((await storage.deployments.get(id))?.status).toBe('queued')
  })

  it('a mismatched typed label returns label_mismatch and leaves the request pending (R7.7, R28.5)', async () => {
    const id = await validatedOrgDeployment()
    const requestId = await requestDeployment(id)

    for (const typed of ['production', 'Production ', 'Prod']) {
      expect(await approvals.approve(requestId, typed, { kind: 'ui' })).toEqual({ ok: false, reason: 'label_mismatch' })
    }
    expect(await approvals.get(requestId)).toMatchObject({ status: 'pending', decidedAt: null })
    expect((await storage.deployments.get(id))?.status).toBe('queued')
  })

  it('advancing the clock 24 hours marks it expired (R7.13, R28.5)', async () => {
    const id = await validatedOrgDeployment()
    const requestId = await requestDeployment(id)

    clockMs += APPROVAL_TTL_MS - 1
    expect(await approvals.get(requestId)).toMatchObject({ status: 'pending' })
    clockMs += 1
    expect(await approvals.get(requestId)).toMatchObject({ status: 'expired' })
    expect(await approvals.approve(requestId, 'Production', { kind: 'ui' })).toEqual({ ok: false, reason: 'expired' })
    expect((await storage.deployments.get(id))?.status).toBe('queued')
  })

  it('a gate refusal after approval gives failed_to_start with the deployment still queued (R7.10)', async () => {
    const id = await validatedOrgDeployment('Agent release')
    const other = await validatedOrgDeployment('Screens release')
    const requestId = await requestDeployment(id)

    // Another deployment now runs on Production, so the run gate refuses the approved one.
    const started = await deployments.start(other, { typedLabel: 'Production' })
    if (!started.ok) throw new Error(started.message)

    const result = await approvals.approve(requestId, 'Production', { kind: 'ui' })
    expect(result).toMatchObject({ ok: false, reason: 'failed_to_start', gateReasons: ['target_busy'] })
    expect(await approvals.get(requestId)).toMatchObject({ status: 'failed_to_start', failureReasons: ['target_busy'] })
    expect((await storage.deployments.get(id))?.status).toBe('queued')
  })

  it('a promotion rejection fails the run with "rejected by the Local_User" (R7.11)', async () => {
    const { deploymentId, promotionId, runId, requestId } = await pendingPromotion()

    expect(await approvals.reject(requestId)).toMatchObject({ ok: true, request: { status: 'rejected' } })
    expect(await runOutcome(runId)).toEqual({ status: 'failed', finish: REJECTED_RUN_REASON })
    expect((await storage.promotions.get(project.id, promotionId))?.state).toBe('failed')
    expect((await storage.deployments.get(deploymentId))?.status).toBe('queued')
  })

  it('a promotion request expired through get fails its run with "approval expired" (R7.13)', async () => {
    const { deploymentId, promotionId, runId, requestId } = await pendingPromotion()

    clockMs += APPROVAL_TTL_MS
    expect(await approvals.get(requestId)).toMatchObject({ status: 'expired' })
    expect(await runOutcome(runId)).toEqual({ status: 'failed', finish: EXPIRED_RUN_REASON })
    expect((await storage.promotions.get(project.id, promotionId))?.state).toBe('failed')
    expect((await storage.deployments.get(deploymentId))?.status).toBe('queued')

    // The sweep finds nothing left to expire, and a second read changes nothing.
    expect(await approvals.expireDue()).toBe(0)
    expect(await approvals.get(requestId)).toMatchObject({ status: 'expired' })
  })
})
