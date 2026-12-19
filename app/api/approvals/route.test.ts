// Route tests for the approval routes (task 17.2; R7.7, R7.9 to R7.11, R25.2 to R25.4).
//
// The real deployment routes, deployment service, and approval service run
// over MemoryStorage and the SampleOrgGateway. Date is faked so a validation
// can finish (the Job_Monitor is ticked) and a request can reach its expiry.
// The agent side is `getMcpServices().approvals.request`, as the MCP tools call it.

import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { setApprovalRecheckHook } from '@/lib/approvals/hooks'
import { setOrgDetailServiceForTests } from '@/lib/org-details/service'
import { resetConfigForTests } from '@/lib/config'
import { createJobMonitor } from '@/lib/deployments/job-monitor'
import { resetOrgRegistryForTests } from '@/lib/environments/registry'
import { setOrgGatewayForTests } from '@/lib/salesforce'
import { SAMPLE_RUN_DURATION_MS, SampleOrgGateway } from '@/lib/salesforce/sample-gateway'
import { resetStorageForTests, setStorageForTests } from '@/lib/storage'
import { MemoryStorage } from '@/lib/storage/memory'
import { APPROVAL_TTL_MS } from '@/mcp/approvals/service'
import { getMcpServices, resetMcpServicesForTests } from '@/mcp/services'

import * as deploymentsRoute from '../deployments/route'
import * as queueRoute from '../deployments/[id]/queue/route'
import * as selectionRoute from '../deployments/[id]/selection/route'
import * as validateRoute from '../deployments/[id]/validate/route'
import * as changesRoute from '../environments/[id]/changes/route'
import * as environmentsRoute from '../environments/route'
import * as approvalsRoute from './route'
import * as approvalRoute from './[id]/route'
import * as approveRoute from './[id]/approve/route'
import * as rejectRoute from './[id]/reject/route'

const BASE = 'http://127.0.0.1:3000'
const CLIENT = { name: 'claude-code', version: '1.2.3' }

let storage: MemoryStorage
let gateway: SampleOrgGateway
let dataDir: string
const previousEnv: Record<string, string | undefined> = {}

function ctx(id: string) {
  return { params: Promise.resolve({ id }) }
}

function post(pathname: string, body?: unknown, method = 'POST'): Request {
  return new Request(`${BASE}${pathname}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

function get(pathname: string): Request {
  return new Request(`${BASE}${pathname}`)
}

async function saveEnv(alias: string, label: string): Promise<{ id: string }> {
  const response = await environmentsRoute.POST(post('/api/environments', { username: `${alias}@opendeploy.sample`, label }))
  expect(response.status).toBe(201)
  return (await response.json()).environment
}

/** Starts a validation through the route, then advances the clock and ticks the Job_Monitor until it finishes. */
async function validate(id: string): Promise<void> {
  const started = await validateRoute.POST(post(`/api/deployments/${id}/validate`, {}), ctx(id))
  expect(started.status).toBeLessThan(300)
  vi.setSystemTime(Date.now() + SAMPLE_RUN_DURATION_MS)
  await createJobMonitor({
    storage: () => storage,
    gateway: async () => gateway,
    now: () => Date.now(),
    dataDir: () => dataDir,
  }).tick()
  expect((await storage.deployments.get(id))?.validation.status).toBe('succeeded')
}

/** A queued, validated Dev -> Production deployment and the agent's pending Approval_Request for it. */
async function pendingApproval(): Promise<{ deploymentId: string; approvalId: string }> {
  const dev = await saveEnv('sample-dev', 'Dev')
  const prod = await saveEnv('sample-prod', 'Production')
  const created = await deploymentsRoute.POST(post('/api/deployments', { name: 'Release', sourceEnvId: dev.id, targetEnvId: prod.id }))
  expect(created.status).toBe(201)
  const deploymentId = (await created.json()).deployment.id as string

  const listed = await changesRoute.GET(get(`/api/environments/${dev.id}/changes`), ctx(dev.id))
  const { changes } = (await listed.json()) as { changes: { id: string; kind: string }[] }
  const changeIds = changes.filter((c) => c.kind !== 'deleted').slice(0, 2).map((c) => c.id)
  const selected = await selectionRoute.PUT(post(`/api/deployments/${deploymentId}/selection`, { changeIds }, 'PUT'), ctx(deploymentId))
  expect(selected.status).toBe(200)
  expect((await queueRoute.POST(post(`/api/deployments/${deploymentId}/queue`), ctx(deploymentId))).status).toBe(200)
  await validate(deploymentId)

  const requested = await getMcpServices().approvals.request({ kind: 'deployment', deploymentId, client: CLIENT, agentJobId: null })
  if (!requested.ok) throw new Error(requested.reason)
  return { deploymentId, approvalId: requested.request.id }
}

function approve(id: string, typedLabel: string): Promise<Response> {
  return approveRoute.POST(post(`/api/approvals/${id}/approve`, { typedLabel }), ctx(id))
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-05-04T12:00:00.000Z'))
  for (const key of ['OPENDEPLOY_ORG_SOURCE', 'OPENDEPLOY_DATA_DIR']) previousEnv[key] = process.env[key]
  dataDir = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-approval-routes-'))
  process.env.OPENDEPLOY_ORG_SOURCE = 'sample'
  process.env.OPENDEPLOY_DATA_DIR = dataDir
  resetConfigForTests()
  resetOrgRegistryForTests()
  resetMcpServicesForTests()
  setOrgDetailServiceForTests()
  storage = new MemoryStorage()
  setStorageForTests(storage)
  gateway = new SampleOrgGateway()
  setOrgGatewayForTests(gateway)
})

afterEach(async () => {
  setApprovalRecheckHook(null)
  resetMcpServicesForTests()
  setOrgGatewayForTests(null)
  resetStorageForTests()
  resetOrgRegistryForTests()
  setOrgDetailServiceForTests()
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  resetConfigForTests()
  vi.useRealTimers()
  await rm(dataDir, { recursive: true, force: true })
})

describe('POST /api/approvals/[id]/approve', () => {
  it('a wrong typed label gives 400 confirmation_mismatch and leaves the request pending (R7.7)', async () => {
    const { deploymentId, approvalId } = await pendingApproval()

    const response = await approve(approvalId, 'production')
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ code: 'confirmation_mismatch', approval: { id: approvalId, status: 'pending' } })
    expect((await storage.approvals.get(approvalId))?.status).toBe('pending')
    expect((await storage.deployments.get(deploymentId))?.status).toBe('queued')
  })

  it('the right typed label starts the deployment and consumes the request (R7.9, R25.4)', async () => {
    const { deploymentId, approvalId } = await pendingApproval()

    const response = await approve(approvalId, 'Production')
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.approval).toMatchObject({ id: approvalId, status: 'consumed', approverChannel: 'ui' })
    expect(body.deployment).toMatchObject({ id: deploymentId, status: 'running' })

    // A second approval of the same request changes nothing.
    const again = await approve(approvalId, 'Production')
    expect(again.status).toBe(409)
    expect(await again.json()).toMatchObject({ code: 'not_pending', status: 'consumed' })
  })

  it('an expired request gives 409 expired and the deployment stays queued (R7.13)', async () => {
    const { deploymentId, approvalId } = await pendingApproval()

    vi.setSystemTime(Date.now() + APPROVAL_TTL_MS)
    const response = await approve(approvalId, 'Production')
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: 'expired', approval: { status: 'expired' } })
    expect((await storage.deployments.get(deploymentId))?.status).toBe('queued')
  })

  it('a request whose validation changed gives 409 invalidated (R7.12)', async () => {
    const { deploymentId, approvalId } = await pendingApproval()

    // A new validation replaces the one the approval is bound to.
    await validate(deploymentId)
    const response = await approve(approvalId, 'Production')
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({
      code: 'invalidated',
      invalidatedBy: 'validation',
      approval: { status: 'invalidated' },
    })
    expect((await storage.deployments.get(deploymentId))?.status).toBe('queued')
  })

  it('an unknown id gives 404 and a missing typed label gives 400 invalid_body', async () => {
    expect((await approve('AP9999', 'Production')).status).toBe(404)
    const bad = await approveRoute.POST(post('/api/approvals/AP9999/approve', {}), ctx('AP9999'))
    expect(bad.status).toBe(400)
    expect((await bad.json()).code).toBe('invalid_body')
  })
})

describe('GET /api/approvals and /api/approvals/[id]', () => {
  it('lists and counts pending requests, leaves expired ones out of the count, and hides the other mode (R25.1 to R25.3)', async () => {
    const { deploymentId, approvalId } = await pendingApproval()

    const list = await (await approvalsRoute.GET(get('/api/approvals?status=pending'))).json()
    expect(list.approvals).toHaveLength(1)
    expect(list.approvals[0]).toMatchObject({
      id: approvalId,
      kind: 'deployment',
      targetLabel: 'Production',
      requestedBy: CLIENT,
      deploymentName: 'Release',
      address: `/approvals/${approvalId}`,
    })
    expect(await (await approvalsRoute.GET(get('/api/approvals?status=pending&countOnly=1'))).json()).toEqual({ pending: 1 })

    const detail = await approvalRoute.GET(get(`/api/approvals/${approvalId}`), ctx(approvalId))
    expect(detail.status).toBe(200)
    const { approval } = await detail.json()
    expect(approval).toMatchObject({
      id: approvalId,
      testLevel: 'RunLocalTests',
      comparisonPath: `/deployments/${deploymentId}/review`,
      validation: { status: 'succeeded', matchesApproval: true },
      promotion: null,
    })
    expect(approval.changes).toHaveLength(2)
    expect(typeof approval.quickDeployEligible).toBe('boolean')

    const bad = await approvalsRoute.GET(get('/api/approvals?status=bogus'))
    expect(bad.status).toBe(400)

    vi.setSystemTime(Date.now() + APPROVAL_TTL_MS)
    expect(await (await approvalsRoute.GET(get('/api/approvals?countOnly=1'))).json()).toEqual({ pending: 0 })
    const expired = await (await approvalsRoute.GET(get('/api/approvals?status=expired'))).json()
    expect(expired.approvals.map((a: { id: string }) => a.id)).toEqual([approvalId])

    process.env.OPENDEPLOY_ORG_SOURCE = 'cli'
    resetConfigForTests()
    expect((await (await approvalsRoute.GET(get('/api/approvals'))).json()).approvals).toEqual([])
    expect((await approvalRoute.GET(get(`/api/approvals/${approvalId}`), ctx(approvalId))).status).toBe(404)
  })
})

describe('POST /api/approvals/[id]/reject', () => {
  it('rejects a pending request and leaves the deployment queued (R7.11)', async () => {
    const { deploymentId, approvalId } = await pendingApproval()

    const response = await rejectRoute.POST(post(`/api/approvals/${approvalId}/reject`), ctx(approvalId))
    expect(response.status).toBe(200)
    expect((await response.json()).approval).toMatchObject({ id: approvalId, status: 'rejected' })
    expect((await storage.deployments.get(deploymentId))?.status).toBe('queued')

    const again = await rejectRoute.POST(post(`/api/approvals/${approvalId}/reject`), ctx(approvalId))
    expect(again.status).toBe(409)
    expect(await again.json()).toMatchObject({ code: 'not_pending', status: 'rejected' })
  })
})
