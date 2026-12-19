import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { notifyDeploymentChanged, setApprovalRecheckHook } from '../../lib/approvals/hooks'
import { listChanges } from '../../lib/changes/finder'
import { setOrgDetailServiceForTests } from '../../lib/org-details/service'
import { createJobMonitor } from '../../lib/deployments/job-monitor'
import { createDeploymentService, type DeploymentService } from '../../lib/deployments/service'
import { createOrgRegistry } from '../../lib/environments/registry'
import { setOrgGatewayForTests } from '../../lib/salesforce'
import { SAMPLE_RUN_DURATION_MS, SampleOrgGateway } from '../../lib/salesforce/sample-gateway'
import { resetStorageForTests, setStorageForTests, type Environment } from '../../lib/storage'
import { MemoryStorage } from '../../lib/storage/memory'
import { createBindingCapture } from './binding'
import { installApprovalRecheckHook } from './recheck-hook'
import { createApprovalService, type ApprovalService } from './service'

// Task 6.11: the domain services call the approval invalidation hook after a
// stored change (R7.12), and a start from the screens ends a pending agent
// request without creating one (R7.16).

let clockMs: number
const now = () => new Date(clockMs)
let storage: MemoryStorage
let gateway: SampleOrgGateway
let dataDir: string
let deployments: DeploymentService
let approvals: ApprovalService
let dev: Environment
let prod: Environment

const CLIENT = { name: 'claude-code', version: '1.2.3' }

async function saveEnv(alias: string, label: string, orgType: Environment['orgType']): Promise<Environment> {
  return storage.environments.create({ username: `${alias}@opendeploy.sample`, alias, label, orgType, instanceUrl: null, mode: 'sample' })
}

/** A queued Dev -> Production deployment with two changes selected. */
async function queuedDeployment(): Promise<string> {
  const created = await deployments.create({ name: 'Release', sourceEnvId: dev.id, targetEnvId: prod.id })
  if (!created.ok) throw new Error(created.message)
  const { changes } = await listChanges(dev.id, { now })
  const selected = await deployments.saveSelection(created.deployment.id, [changes[0].id, changes[1].id])
  if (!selected.ok) throw new Error(selected.message)
  const queued = await deployments.queue(created.deployment.id)
  if (!queued.ok) throw new Error(queued.message)
  return created.deployment.id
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

async function pendingRequest(id: string): Promise<string> {
  const result = await approvals.request({ kind: 'deployment', deploymentId: id, client: CLIENT, agentJobId: null })
  if (!result.ok) throw new Error(result.reason)
  expect(result.request.status).toBe('pending')
  return result.request.id
}

beforeEach(async () => {
  clockMs = Date.parse('2026-05-04T12:00:00.000Z')
  setOrgDetailServiceForTests()
  storage = new MemoryStorage({ now })
  setStorageForTests(storage)
  gateway = new SampleOrgGateway({ now: () => clockMs })
  setOrgGatewayForTests(gateway)
  dataDir = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-recheck-'))
  const registry = createOrgRegistry({ storage: () => storage, gateway: async () => gateway, mode: () => 'sample', now: () => clockMs })
  deployments = createDeploymentService({
    storage: () => storage,
    gateway: async () => gateway,
    registry: () => registry,
    mode: () => 'sample',
    now,
    dataDir: () => dataDir,
  })
  const capture = createBindingCapture({
    getDeployment: (id) => storage.deployments.get(id),
    currentSelectionHash: (id) => deployments.currentSelectionHash(id),
    getPromotion: (projectId, id) => storage.promotions.get(projectId, id),
    readPromotionHead: async () => null,
  })
  approvals = createApprovalService({
    storage: () => storage,
    now: () => clockMs,
    capture,
    runner: {
      startDeployment: (id, options) => deployments.start(id, options),
      confirmPromotion: async () => {
        throw new Error('not used')
      },
      failRun: async () => {
        throw new Error('not used')
      },
    },
  })
  installApprovalRecheckHook(approvals)
  dev = await saveEnv('sample-dev', 'Dev', 'sandbox')
  prod = await saveEnv('sample-prod', 'Production', 'production')
})

afterEach(async () => {
  setApprovalRecheckHook(null)
  setOrgDetailServiceForTests()
  setOrgGatewayForTests(null)
  resetStorageForTests()
  await rm(dataDir, { recursive: true, force: true })
})

describe('notifyDeploymentChanged', () => {
  it('does nothing without a hook, and never throws when the hook fails', async () => {
    setApprovalRecheckHook(null)
    await expect(notifyDeploymentChanged('d1')).resolves.toBeUndefined()

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    setApprovalRecheckHook(async () => {
      throw new Error('storage down')
    })
    await expect(notifyDeploymentChanged('d1')).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalledOnce()
    warn.mockRestore()
  })

  it('is called by saveSelection, queue, validate, the Job_Monitor, start, and cancel', async () => {
    const seen: string[] = []
    setApprovalRecheckHook(async (id) => {
      seen.push(id)
    })
    const id = await queuedDeployment()
    expect(seen).toEqual([id, id]) // saveSelection, queue
    await validate(id)
    expect(seen).toHaveLength(4) // validate, then the monitor recording the result
    const started = await deployments.start(id, { typedLabel: 'Production' })
    if (!started.ok) throw new Error(started.message)
    expect(seen).toHaveLength(5)
    expect((await deployments.cancel(id)).ok).toBe(true)
    expect(seen).toEqual([id, id, id, id, id, id])
  })

  it('does not fail a domain operation when the hook throws', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    setApprovalRecheckHook(async () => {
      throw new Error('boom')
    })
    const id = await queuedDeployment()
    expect((await storage.deployments.get(id))?.status).toBe('queued')
    warn.mockRestore()
  })
})

describe('recheckForDeployment through the hook', () => {
  it('invalidates a pending request when the selection hash changes', async () => {
    const id = await queuedDeployment()
    await validate(id)
    const requestId = await pendingRequest(id)

    // A queued org deployment cannot change its selection through the service (only a
    // project's files can, R6.4), so the live hash is edited and the hook is called
    // the way `saveSelection` calls it.
    const edited = new Set<string>()
    const capture = createBindingCapture({
      getDeployment: (d) => storage.deployments.get(d),
      currentSelectionHash: async (d) => {
        const current = await deployments.currentSelectionHash(d)
        return current.ok && edited.has(d) ? { ok: true, hash: 'f'.repeat(64) } : current
      },
      getPromotion: async () => null,
      readPromotionHead: async () => null,
    })
    installApprovalRecheckHook(createApprovalService({ storage: () => storage, now: () => clockMs, capture }))
    edited.add(id)
    await notifyDeploymentChanged(id)

    expect(await storage.approvals.get(requestId)).toMatchObject({ status: 'invalidated', invalidatedBy: 'selection' })
  })

  it('invalidates a pending request when a new validation starts', async () => {
    const id = await queuedDeployment()
    await validate(id)
    const requestId = await pendingRequest(id)

    const again = await deployments.validate(id)
    expect(again.ok).toBe(true)
    expect(await storage.approvals.get(requestId)).toMatchObject({ status: 'invalidated', invalidatedBy: 'validation' })
  })

  it('cancels a pending request, channel system, when the Local_User starts the deployment from the screens', async () => {
    const id = await queuedDeployment()
    await validate(id)
    const requestId = await pendingRequest(id)

    // The screens' start keeps its typed-label confirmation and creates no Approval_Request (R7.16).
    const started = await deployments.start(id, { typedLabel: 'Production' })
    expect(started.ok).toBe(true)
    expect(await storage.approvals.get(requestId)).toMatchObject({ status: 'canceled' })
    expect(await storage.approvals.list({ deploymentId: id })).toHaveLength(1)
    const { items } = await storage.agentAudit.list({ kind: 'approval', limit: 50 })
    expect(items.find((entry) => entry.approvalEvent === 'canceled')).toMatchObject({ channel: 'system', approvalId: requestId })
    expect(await approvals.approve(requestId, 'Production', { kind: 'ui' })).toMatchObject({ ok: false, reason: 'not_pending' })
  })

  it('leaves a request being approved alone: approve starts the deployment and consumes it', async () => {
    const id = await queuedDeployment()
    await validate(id)
    const requestId = await pendingRequest(id)

    const result = await approvals.approve(requestId, 'Production', { kind: 'ui' })
    expect(result).toMatchObject({ ok: true, request: { id: requestId, status: 'consumed' }, deployment: { status: 'running' } })
    const { items } = await storage.agentAudit.list({ kind: 'approval', limit: 50 })
    expect(items.some((entry) => entry.approvalEvent === 'canceled')).toBe(false)
  })
})
