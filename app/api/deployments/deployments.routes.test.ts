import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { serviceFailureStatus } from '@/lib/api/deployment-errors'
import { setOrgDetailServiceForTests } from '@/lib/org-details/service'
import { resetConfigForTests } from '@/lib/config'
import { selectionHash } from '@/lib/deployments/run-gate'
import { resetOrgRegistryForTests } from '@/lib/environments/registry'
import { setOrgGatewayForTests } from '@/lib/salesforce'
import { SampleOrgGateway } from '@/lib/salesforce/sample-gateway'
import { resetStorageForTests, setStorageForTests } from '@/lib/storage'
import { MemoryStorage } from '@/lib/storage/memory'

import * as environmentsRoute from '../environments/route'
import * as changesRoute from '../environments/[id]/changes/route'
import * as deploymentsRoute from './route'
import * as deploymentRoute from './[id]/route'
import * as selectionRoute from './[id]/selection/route'
import * as queueRoute from './[id]/queue/route'
import * as validateRoute from './[id]/validate/route'
import * as startRoute from './[id]/start/route'
import * as cancelRoute from './[id]/cancel/route'
import * as diffRoute from './[id]/diff/route'

const BASE = 'http://127.0.0.1:3000'

let storage: MemoryStorage
let dataDir: string
const previousEnv: Record<string, string | undefined> = {}

function ctx(id: string) {
  return { params: Promise.resolve({ id }) }
}

function post(pathname: string, body?: unknown, method = 'POST'): Request {
  return new Request(`${BASE}${pathname}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  })
}

async function saveEnv(alias: string, label: string): Promise<{ id: string; username: string }> {
  const response = await environmentsRoute.POST(post('/api/environments', { username: `${alias}@opendeploy.sample`, label }))
  expect(response.status).toBe(201)
  return (await response.json()).environment
}

async function createDeployment(source: { id: string }, target: { id: string }, name = 'Release') {
  const response = await deploymentsRoute.POST(post('/api/deployments', { name, sourceEnvId: source.id, targetEnvId: target.id }))
  expect(response.status).toBe(201)
  return (await response.json()).deployment as { id: string; status: string }
}

/** Ids of the first `count` selectable changes in the source Environment. */
async function changeIds(envId: string, count = 2): Promise<string[]> {
  const response = await changesRoute.GET(new Request(`${BASE}/api/environments/${envId}/changes`), ctx(envId))
  const { changes } = (await response.json()) as { changes: { id: string; kind: string }[] }
  return changes.filter((change) => change.kind !== 'deleted').slice(0, count).map((change) => change.id)
}

async function queuedDeployment(source: { id: string }, target: { id: string }, name?: string) {
  const deployment = await createDeployment(source, target, name)
  const ids = await changeIds(source.id)
  const selected = await selectionRoute.PUT(post(`/api/deployments/${deployment.id}/selection`, { changeIds: ids }, 'PUT'), ctx(deployment.id))
  expect(selected.status).toBe(200)
  const queued = await queueRoute.POST(post(`/api/deployments/${deployment.id}/queue`), ctx(deployment.id))
  expect(queued.status).toBe(200)
  return { id: deployment.id, ids }
}

let dev: { id: string; username: string }
let qa: { id: string; username: string }
let prod: { id: string; username: string }

beforeEach(async () => {
  for (const key of ['OPENDEPLOY_ORG_SOURCE', 'OPENDEPLOY_DATA_DIR']) previousEnv[key] = process.env[key]
  dataDir = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-routes-'))
  process.env.OPENDEPLOY_ORG_SOURCE = 'sample'
  process.env.OPENDEPLOY_DATA_DIR = dataDir
  resetConfigForTests()
  resetOrgRegistryForTests()
  setOrgDetailServiceForTests()
  storage = new MemoryStorage()
  setStorageForTests(storage)
  setOrgGatewayForTests(new SampleOrgGateway())
  dev = await saveEnv('sample-dev', 'Dev')
  qa = await saveEnv('sample-qa', 'QA')
  prod = await saveEnv('sample-prod', 'Production')
})

afterEach(async () => {
  setOrgGatewayForTests(null)
  resetStorageForTests()
  resetOrgRegistryForTests()
  setOrgDetailServiceForTests()
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  resetConfigForTests()
  await rm(dataDir, { recursive: true, force: true })
})

describe('GET /api/deployments', () => {
  it('lists only deployments of the current org data source mode (Req 5.4, 5.5)', async () => {
    const sample = await createDeployment(dev, qa, 'Sample release')
    const cliEnv = (username: string, label: string) =>
      storage.environments.create({ username, alias: null, label, orgType: 'sandbox', instanceUrl: null, mode: 'cli' })
    const cliSource = await cliEnv('a@example.com', 'Sand')
    const cliTarget = await cliEnv('b@example.com', 'Prod')
    const cli = await storage.deployments.create({
      mode: 'cli',
      name: 'CLI release',
      sourceEnvId: cliSource.id,
      targetEnvId: cliTarget.id,
      sourceUsername: 'a@example.com',
      targetUsername: 'b@example.com',
      sourceLabel: 'Sand',
      targetLabel: 'Prod',
      targetOrgType: 'production',
      selectionHash: selectionHash([]),
    })

    const list = await (await deploymentsRoute.GET()).json()
    expect(list.deployments.map((d: { id: string }) => d.id)).toEqual([sample.id])
    expect(list.deployments[0].steps).toHaveLength(4)

    expect((await deploymentRoute.GET(new Request(`${BASE}/api/deployments/${cli.id}`), ctx(cli.id))).status).toBe(404)

    process.env.OPENDEPLOY_ORG_SOURCE = 'cli'
    resetConfigForTests()
    const cliList = await (await deploymentsRoute.GET()).json()
    expect(cliList.deployments.map((d: { id: string }) => d.id)).toEqual([cli.id])
  })

  it('labels an agent-created deployment with its Client_Identity and a user-created one with null (R25.5)', async () => {
    const byAgent = await createDeployment(dev, qa, 'Agent release')
    const byUser = await createDeployment(dev, qa, 'User release')
    await storage.agentOrigins.record('deployment', '', byAgent.id, { name: 'Claude Code', version: '1.2.0' }, 'session-1')

    const list = await (await deploymentsRoute.GET()).json()
    const startedBy = Object.fromEntries(
      list.deployments.map((d: { id: string; startedBy: unknown }) => [d.id, d.startedBy]),
    )
    expect(startedBy[byAgent.id]).toEqual({ kind: 'agent', client: 'Claude Code', version: '1.2.0' })
    expect(startedBy[byUser.id]).toBeNull()
    // `approval` stays on each item.
    expect(list.deployments.every((d: { approval: unknown }) => d.approval === null)).toBe(true)

    const agentDetail = await (await deploymentRoute.GET(new Request(`${BASE}/api/deployments/${byAgent.id}`), ctx(byAgent.id))).json()
    expect(agentDetail.deployment.startedBy).toEqual({ kind: 'agent', client: 'Claude Code', version: '1.2.0' })
    expect(agentDetail.deployment.approval).toBeNull()
    const userDetail = await (await deploymentRoute.GET(new Request(`${BASE}/api/deployments/${byUser.id}`), ctx(byUser.id))).json()
    expect(userDetail.deployment.startedBy).toBeNull()
  })
})

describe('POST /api/deployments', () => {
  it('creates a draft with the environment snapshot', async () => {
    const response = await deploymentsRoute.POST(post('/api/deployments', { name: ' Dev to QA ', sourceEnvId: dev.id, targetEnvId: qa.id }))
    expect(response.status).toBe(201)
    const { deployment } = await response.json()
    expect(deployment).toMatchObject({
      name: 'Dev to QA',
      status: 'draft',
      mode: 'sample',
      sourceLabel: 'Dev',
      targetLabel: 'QA',
      sourceUsername: dev.username,
      targetOrgType: 'sandbox',
      changes: [],
    })
  })

  it('rejects bad bodies, same environments, and unsaved environments with 400', async () => {
    expect((await deploymentsRoute.POST(post('/api/deployments', '{nope'))).status).toBe(400)
    const missing = await deploymentsRoute.POST(post('/api/deployments', { name: 'X', sourceEnvId: dev.id }))
    expect(missing.status).toBe(400)
    expect((await missing.json()).code).toBe('invalid_body')

    const same = await deploymentsRoute.POST(post('/api/deployments', { name: 'X', sourceEnvId: dev.id, targetEnvId: dev.id }))
    expect(same.status).toBe(400)
    expect((await same.json()).code).toBe('same_environment')

    const unsaved = await deploymentsRoute.POST(post('/api/deployments', { name: 'X', sourceEnvId: dev.id, targetEnvId: 'nope' }))
    expect(unsaved.status).toBe(400)
    expect(await unsaved.json()).toMatchObject({ code: 'environment_not_saved', side: 'target' })
  })
})

describe('selection and queue', () => {
  it('saves a selection, rejects unknown ids, and queues', async () => {
    const deployment = await createDeployment(dev, qa)
    const ids = await changeIds(dev.id)

    const unknown = await selectionRoute.PUT(
      post(`/api/deployments/${deployment.id}/selection`, { changeIds: ['ApexClass:DoesNotExist'] }, 'PUT'),
      ctx(deployment.id),
    )
    expect(unknown.status).toBe(400)
    expect(await unknown.json()).toMatchObject({ code: 'unknown_changes', ids: ['ApexClass:DoesNotExist'] })

    const bad = await selectionRoute.PUT(post(`/api/deployments/${deployment.id}/selection`, { changeIds: 'x' }, 'PUT'), ctx(deployment.id))
    expect(bad.status).toBe(400)

    const emptyQueue = await queueRoute.POST(post(`/api/deployments/${deployment.id}/queue`), ctx(deployment.id))
    expect(emptyQueue.status).toBe(400)
    expect((await emptyQueue.json()).code).toBe('no_changes')

    const saved = await selectionRoute.PUT(post(`/api/deployments/${deployment.id}/selection`, { changeIds: ids }, 'PUT'), ctx(deployment.id))
    expect(saved.status).toBe(200)
    expect((await saved.json()).deployment.changes.map((c: { id: string }) => c.id)).toEqual(ids)

    const queued = await queueRoute.POST(post(`/api/deployments/${deployment.id}/queue`), ctx(deployment.id))
    expect(queued.status).toBe(200)
    expect((await queued.json()).deployment.status).toBe('queued')

    const again = await queueRoute.POST(post(`/api/deployments/${deployment.id}/queue`), ctx(deployment.id))
    expect(again.status).toBe(409)
    expect(await again.json()).toMatchObject({ code: 'wrong_status', status: 'queued' })

    const missing = await queueRoute.POST(post('/api/deployments/nope/queue'), ctx('nope'))
    expect(missing.status).toBe(404)
  })
})

describe('POST /api/deployments/[id]/validate', () => {
  it('starts a validation with the requested test level, with or without a body', async () => {
    const { id } = await queuedDeployment(dev, qa)
    const response = await validateRoute.POST(post(`/api/deployments/${id}/validate`, { testLevel: 'RunLocalTests' }), ctx(id))
    expect(response.status).toBe(202)
    const body = await response.json()
    expect(body.ok).toBe(true)
    expect(body.checks.every((check: { passed: boolean }) => check.passed)).toBe(true)
    expect(body.deployment.validation).toMatchObject({ status: 'running', testLevel: 'RunLocalTests' })

    const other = await queuedDeployment(dev, prod, 'To prod')
    const noBody = await validateRoute.POST(post(`/api/deployments/${other.id}/validate`), ctx(other.id))
    expect(noBody.status).toBe(202)
    expect((await noBody.json()).deployment.validation.testLevel).toBe('RunLocalTests')
  })

  it('returns 409 with the checks when a check fails, and 400 for an unknown test level', async () => {
    const deployment = await createDeployment(dev, qa)
    const failed = await validateRoute.POST(post(`/api/deployments/${deployment.id}/validate`, {}), ctx(deployment.id))
    expect(failed.status).toBe(409)
    const body = await failed.json()
    expect(body.code).toBe('checks_failed')
    expect(body.checks.find((check: { id: string }) => check.id === 'selection').passed).toBe(false)

    const bad = await validateRoute.POST(post(`/api/deployments/${deployment.id}/validate`, { testLevel: 'Everything' }), ctx(deployment.id))
    expect(bad.status).toBe(400)
  })
})

describe('POST /api/deployments/[id]/start', () => {
  it('starts a sandbox deployment and refuses a second run on the same target (Req 10.1, 10.11)', async () => {
    const first = await queuedDeployment(dev, qa, 'First')
    const started = await startRoute.POST(post(`/api/deployments/${first.id}/start`), ctx(first.id))
    expect(started.status).toBe(202)
    const body = await started.json()
    expect(body).toMatchObject({ plan: 'deploy', deployment: { status: 'running' } })
    expect(body.deployment.deployJobId).toEqual(expect.any(String))

    const second = await queuedDeployment(dev, qa, 'Second')
    const refused = await startRoute.POST(post(`/api/deployments/${second.id}/start`, {}), ctx(second.id))
    expect(refused.status).toBe(409)
    const refusal = await refused.json()
    expect(refusal.code).toBe('gate_failed')
    expect(refusal.runningDeployment).toMatchObject({ id: first.id, name: 'First' })
    expect(refusal.reasons).toEqual([{ code: 'target_busy', message: 'Another deployment (First) is running on QA.' }])
  })

  it('requires a successful validation for production (Req 11.1)', async () => {
    const { id } = await queuedDeployment(dev, prod)
    const response = await startRoute.POST(post(`/api/deployments/${id}/start`, { confirmLabel: 'Production' }), ctx(id))
    expect(response.status).toBe(409)
    const body = await response.json()
    expect(body.code).toBe('gate_failed')
    expect(body.reasons).toEqual([
      { code: 'validation_required', message: 'Deployments to Production need a successful validation first.' },
    ])
    expect((await storage.deployments.get(id))?.status).toBe('queued')
  })

  it('keeps production queued when the typed label does not match, then starts with the exact label (Req 11.4, 11.5)', async () => {
    const { id } = await queuedDeployment(dev, prod)
    expect((await validateRoute.POST(post(`/api/deployments/${id}/validate`), ctx(id))).status).toBe(202)
    await storage.deployments.finishValidation(id, {
      status: 'succeeded',
      finishedAt: new Date().toISOString(),
      quickDeployEligible: false,
      errors: [],
      testFailures: [],
    })

    for (const confirmLabel of [undefined, 'production', 'Production ']) {
      const response = await startRoute.POST(post(`/api/deployments/${id}/start`, confirmLabel === undefined ? {} : { confirmLabel }), ctx(id))
      expect(response.status).toBe(400)
      const body = await response.json()
      expect(body.code).toBe('gate_failed')
      expect(body.reasons).toEqual([{ code: 'confirmation_mismatch', message: 'Type Production exactly to confirm the deployment.' }])
      expect((await storage.deployments.get(id))?.status).toBe('queued')
    }

    const started = await startRoute.POST(post(`/api/deployments/${id}/start`, { confirmLabel: 'Production' }), ctx(id))
    expect(started.status).toBe(202)
    expect((await started.json()).deployment.status).toBe('running')
  })

  it('validates the body', async () => {
    const { id } = await queuedDeployment(dev, qa)
    expect((await startRoute.POST(post(`/api/deployments/${id}/start`, { confirmLabel: 7 }), ctx(id))).status).toBe(400)
    expect((await startRoute.POST(post(`/api/deployments/${id}/start`, '{bad'), ctx(id))).status).toBe(400)
  })
})

describe('POST /api/deployments/[id]/cancel', () => {
  it('requests cancellation of a running deployment and refuses others', async () => {
    const { id } = await queuedDeployment(dev, qa)
    const notRunning = await cancelRoute.POST(post(`/api/deployments/${id}/cancel`), ctx(id))
    expect(notRunning.status).toBe(409)
    expect((await notRunning.json()).code).toBe('wrong_status')

    await startRoute.POST(post(`/api/deployments/${id}/start`), ctx(id))
    const canceled = await cancelRoute.POST(post(`/api/deployments/${id}/cancel`), ctx(id))
    expect(canceled.status).toBe(202)
    // The status changes only when a later report says the job was canceled (Req 10.9).
    expect((await canceled.json()).deployment.status).toBe('running')

    expect((await cancelRoute.POST(post('/api/deployments/nope/cancel'), ctx('nope'))).status).toBe(404)
  })
})

describe('GET /api/deployments/[id]/diff', () => {
  it('compares each selected change between the source and target orgs (Req 8.1)', async () => {
    const { id, ids } = await queuedDeployment(dev, qa)
    const response = await diffRoute.GET(new Request(`${BASE}/api/deployments/${id}/diff`), ctx(id))
    expect(response.status).toBe(200)
    const { comparisons } = await response.json()
    expect(comparisons.map((c: { changeId: string }) => c.changeId)).toEqual(ids)
    for (const comparison of comparisons) {
      expect(['new', 'modified', 'unchanged', 'could-not-compare']).toContain(comparison.status)
      if (comparison.status !== 'could-not-compare') expect(comparison.files.length).toBeGreaterThan(0)
    }
  })

  it('returns no comparisons for an empty selection and 404 for an unknown deployment', async () => {
    const deployment = await createDeployment(dev, qa)
    const empty = await diffRoute.GET(new Request(`${BASE}/api/deployments/${deployment.id}/diff`), ctx(deployment.id))
    expect(await empty.json()).toEqual({ comparisons: [] })
    expect((await diffRoute.GET(new Request(`${BASE}/api/deployments/nope/diff`), ctx('nope'))).status).toBe(404)
  })
})

describe('serviceFailureStatus', () => {
  it('maps CLI failures to 502, 503, and 504', () => {
    const error = (kind: 'not_installed' | 'timeout' | 'command_failed') => ({ kind, name: 'E', message: 'm' })
    expect(serviceFailureStatus({ ok: false, reason: 'cli_error', error: error('not_installed'), message: 'm' })).toBe(503)
    expect(serviceFailureStatus({ ok: false, reason: 'cli_error', error: error('timeout'), message: 'm' })).toBe(504)
    expect(serviceFailureStatus({ ok: false, reason: 'listing_failed', error: error('command_failed'), message: 'm' })).toBe(502)
  })
})
