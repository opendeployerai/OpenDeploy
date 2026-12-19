// End-to-end route tests in `sample` mode (task 12.1).
//
// These drive the real route handlers in the order the screens call them,
// against SqliteStorage on a temporary file, the SampleOrgGateway with a
// controllable clock, and a Job_Monitor that is ticked as the clock advances.
// No Salesforce CLI process is started (Req 5.2).

import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { setOrgDetailServiceForTests } from '@/lib/org-details/service'
import { resetConfigForTests } from '@/lib/config'
import { createJobMonitor, POLL_INTERVAL_MS, type JobMonitor } from '@/lib/deployments/job-monitor'
import { resetOrgRegistryForTests } from '@/lib/environments/registry'
import { checkRequest } from '@/lib/request-guard'
import { setOrgGatewayForTests } from '@/lib/salesforce'
import { SAMPLE_RUN_DURATION_MS, SampleOrgGateway } from '@/lib/salesforce/sample-gateway'
import { stagingRoot } from '@/lib/salesforce/staging'
import { resetStorageForTests, setStorageForTests } from '@/lib/storage'
import { SqliteStorage } from '@/lib/storage/sqlite'

import * as assistantRoute from './assistant/route'
import * as chatsRoute from './chats/route'
import * as chatRoute from './chats/[id]/route'
import * as cancelRoute from './deployments/[id]/cancel/route'
import * as diffRoute from './deployments/[id]/diff/route'
import * as deploymentRoute from './deployments/[id]/route'
import * as queueRoute from './deployments/[id]/queue/route'
import * as selectionRoute from './deployments/[id]/selection/route'
import * as startRoute from './deployments/[id]/start/route'
import * as validateRoute from './deployments/[id]/validate/route'
import * as deploymentsRoute from './deployments/route'
import * as changesRoute from './environments/[id]/changes/route'
import * as orderRoute from './environments/order/route'
import * as environmentsRoute from './environments/route'
import * as orgsRoute from './orgs/route'

// The model stream is replaced by a fake that finishes with a fixed reply
// through the route's onEnd callback, as in app/api/assistant/route.test.ts.
const stream = vi.hoisted(() => ({
  calls: [] as { uiMessages: unknown[] }[],
  reply: { id: 'reply-1', role: 'assistant' as const, parts: [{ type: 'text', text: 'Dev to QA is ready to validate.' }] },
}))

vi.mock('ai', async (importOriginal) => ({
  ...(await importOriginal<typeof import('ai')>()),
  createAgentUIStreamResponse: async (options: {
    uiMessages: unknown[]
    onEnd: (event: { responseMessage: typeof stream.reply }) => Promise<void>
  }) => {
    stream.calls.push({ uiMessages: options.uiMessages })
    await options.onEnd({ responseMessage: stream.reply })
    return new Response('stream')
  },
}))

vi.mock('@/lib/deployment-assistant', () => ({
  createDeploymentAssistant: () => ({}),
  AssistantNotConfiguredError: class extends Error {},
}))

const PORT = 3000
const HOST = `127.0.0.1:${PORT}`
const BASE = `http://${HOST}`

type Env = { id: string; username: string; label: string }
type DeploymentBody = {
  id: string
  name: string
  status: string
  deployJobId: string | null
  validation: { status: string; testLevel: string | null; quickDeployEligible?: boolean }
  steps: { label: string; state: string }[]
}

let clockMs: number
let dataDir: string
let monitor: JobMonitor
const previousEnv: Record<string, string | undefined> = {}

function ctx(id: string) {
  return { params: Promise.resolve({ id }) }
}

/** A same-origin request from the local browser, as the screens send it. */
function request(pathname: string, method = 'GET', body?: unknown): Request {
  const headers: Record<string, string> = { host: HOST }
  if (method !== 'GET') headers.origin = BASE
  if (body !== undefined) headers['content-type'] = 'application/json'
  return new Request(`${BASE}${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

async function json<T = Record<string, unknown>>(response: Response | Promise<Response>): Promise<T> {
  return (await response).json() as Promise<T>
}

/** Advances the shared clock in one-second ticks, ticking the monitor each second. */
async function advance(ms: number): Promise<void> {
  for (let elapsed = 0; elapsed < ms; elapsed += 1000) {
    clockMs += 1000
    await monitor.tick()
  }
}

async function getDeployment(id: string): Promise<DeploymentBody> {
  const response = await deploymentRoute.GET(request(`/api/deployments/${id}`), ctx(id))
  expect(response.status).toBe(200)
  return (await response.json()).deployment
}

/** Ticks until the deployment (or its validation) leaves `running`, bounded by two full runs. */
async function waitFor(id: string, done: (d: DeploymentBody) => boolean): Promise<DeploymentBody> {
  for (let elapsed = 0; elapsed <= 2 * SAMPLE_RUN_DURATION_MS + POLL_INTERVAL_MS; elapsed += 1000) {
    const deployment = await getDeployment(id)
    if (done(deployment)) return deployment
    await advance(1000)
  }
  throw new Error(`Deployment ${id} did not reach the expected state.`)
}

/** GET /api/orgs, then save each listed sample org as an Environment and set the pipeline order. */
async function setUpEnvironments(): Promise<{ dev: Env; qa: Env; prod: Env }> {
  const orgs = await json<{ orgs: { username: string; alias: string; orgType: string; environment: unknown }[] }>(
    orgsRoute.GET(request('/api/orgs')),
  )
  expect(orgs.orgs.map((org) => org.alias).sort()).toEqual(['sample-dev', 'sample-hotfix', 'sample-prod', 'sample-qa', 'sample-uat'])
  expect(orgs.orgs.every((org) => org.environment === null)).toBe(true)

  const save = async (alias: string, label: string): Promise<Env> => {
    const username = orgs.orgs.find((org) => org.alias === alias)!.username
    const response = await environmentsRoute.POST(request('/api/environments', 'POST', { username, label }))
    expect(response.status).toBe(201)
    return (await response.json()).environment
  }
  // Saved out of pipeline order on purpose; the PUT below fixes it.
  const prod = await save('sample-prod', 'Production')
  const dev = await save('sample-dev', 'Dev')
  const qa = await save('sample-qa', 'QA')

  const ordered = await orderRoute.PUT(request('/api/environments/order', 'PUT', { ids: [dev.id, qa.id, prod.id] }))
  expect(ordered.status).toBe(200)
  const list = await json<{ environments: { id: string; orgType: string; availability: unknown }[] }>(
    environmentsRoute.GET(request('/api/environments')),
  )
  expect(list.environments.map((env) => env.id)).toEqual([dev.id, qa.id, prod.id])
  expect(list.environments.map((env) => env.orgType)).toEqual(['sandbox', 'sandbox', 'production'])
  expect(list.environments.every((env) => (env.availability as { available: boolean }).available)).toBe(true)
  return { dev, qa, prod }
}

/** Create → select the first two selectable changes → queue. */
async function queuedDeployment(source: Env, target: Env, name: string): Promise<{ id: string; ids: string[] }> {
  const created = await deploymentsRoute.POST(
    request('/api/deployments', 'POST', { name, sourceEnvId: source.id, targetEnvId: target.id }),
  )
  expect(created.status).toBe(201)
  const { deployment } = await created.json()
  expect(deployment).toMatchObject({ status: 'draft', sourceLabel: source.label, targetLabel: target.label, mode: 'sample' })

  const listing = await json<{ changes: { id: string; kind: string }[] }>(
    changesRoute.GET(request(`/api/environments/${source.id}/changes`), ctx(source.id)),
  )
  const ids = listing.changes.filter((change) => change.kind !== 'deleted').slice(0, 2).map((change) => change.id)
  expect(ids).toHaveLength(2)

  const selected = await selectionRoute.PUT(
    request(`/api/deployments/${deployment.id}/selection`, 'PUT', { changeIds: ids }),
    ctx(deployment.id),
  )
  expect(selected.status).toBe(200)
  const queued = await queueRoute.POST(request(`/api/deployments/${deployment.id}/queue`, 'POST'), ctx(deployment.id))
  expect(queued.status).toBe(200)
  expect((await queued.json()).deployment.status).toBe('queued')
  return { id: deployment.id, ids }
}

function stagingDir(id: string): string {
  return path.join(stagingRoot(dataDir), id)
}

beforeEach(async () => {
  for (const key of ['OPENDEPLOY_ORG_SOURCE', 'OPENDEPLOY_DATA_DIR', 'OPENDEPLOY_AI_PROVIDER', 'OPENDEPLOY_AI_MODEL', 'OPENDEPLOY_AI_API_KEY', 'OPENDEPLOY_AI_BASE_URL', 'PORT']) {
    previousEnv[key] = process.env[key]
  }
  dataDir = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-e2e-'))
  process.env.OPENDEPLOY_ORG_SOURCE = 'sample'
  process.env.OPENDEPLOY_DATA_DIR = dataDir
  process.env.OPENDEPLOY_AI_PROVIDER = 'openai'
  process.env.OPENDEPLOY_AI_MODEL = 'gpt-test'
  process.env.OPENDEPLOY_AI_API_KEY = 'sk-test-key'
  delete process.env.OPENDEPLOY_AI_BASE_URL
  process.env.PORT = String(PORT)
  resetConfigForTests()
  resetOrgRegistryForTests()
  setOrgDetailServiceForTests()
  stream.calls = []

  // Start from the real clock so storage timestamps and the fake clock agree.
  clockMs = Date.now()
  const storage = new SqliteStorage({ path: path.join(dataDir, 'opendeploy.db') })
  setStorageForTests(storage)
  const gateway = new SampleOrgGateway({ now: () => clockMs })
  setOrgGatewayForTests(gateway)
  monitor = createJobMonitor({
    storage: () => storage,
    gateway: async () => gateway,
    now: () => clockMs,
    dataDir: () => dataDir,
    log: () => undefined,
  })
})

afterEach(async () => {
  monitor.stop()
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

describe('sandbox deployment end to end (Req 8.1, 9.1, 10.1, 10.9)', () => {
  it('sets up environments, compares, validates, deploys, and succeeds with the staging folder removed', async () => {
    const { dev, qa } = await setUpEnvironments()
    const { id, ids } = await queuedDeployment(dev, qa, 'Dev to QA')

    // Compare (review screen).
    const diff = await json<{ comparisons: { changeId: string; status: string; files: unknown[] }[] }>(
      diffRoute.GET(request(`/api/deployments/${id}/diff`), ctx(id)),
    )
    expect(diff.comparisons.map((c) => c.changeId)).toEqual(ids)
    for (const comparison of diff.comparisons) {
      expect(['new', 'modified', 'unchanged']).toContain(comparison.status)
      expect(comparison.files.length).toBeGreaterThan(0)
    }

    // Validate, then let the monitor finish the validation.
    const validated = await validateRoute.POST(request(`/api/deployments/${id}/validate`, 'POST', {}), ctx(id))
    expect(validated.status).toBe(202)
    const validation = await validated.json()
    expect(validation.checks.every((check: { passed: boolean }) => check.passed)).toBe(true)
    expect(validation.deployment.validation).toMatchObject({ status: 'running', testLevel: 'NoTestRun' })

    const afterValidation = await waitFor(id, (d) => d.validation.status !== 'running')
    expect(afterValidation).toMatchObject({ status: 'queued', validation: { status: 'succeeded' } })

    // Start, then tick through the run.
    const started = await startRoute.POST(request(`/api/deployments/${id}/start`, 'POST', {}), ctx(id))
    expect(started.status).toBe(202)
    const startBody = await started.json()
    expect(startBody).toMatchObject({ plan: 'deploy', deployment: { status: 'running' } })
    expect(startBody.deployment.deployJobId).toEqual(expect.any(String))
    expect(existsSync(stagingDir(id))).toBe(true)

    await advance(POLL_INTERVAL_MS)
    const midway = await getDeployment(id)
    expect(midway.status).toBe('running')
    expect(midway.steps).toHaveLength(4)

    const finished = await waitFor(id, (d) => d.status !== 'running')
    expect(finished.status).toBe('succeeded')
    expect(finished.steps.every((step) => step.state === 'done')).toBe(true)
    expect(existsSync(stagingDir(id))).toBe(false)

    // The finished deployment is listed in sample mode.
    const list = await json<{ deployments: { id: string; status: string }[] }>(deploymentsRoute.GET())
    expect(list.deployments).toEqual([expect.objectContaining({ id, status: 'succeeded' })])
  })
})

describe('production deployment end to end (Req 11.1, 11.4)', () => {
  it('requires a validation and the exact target label, then quick deploys to success', async () => {
    const { dev, prod } = await setUpEnvironments()
    const { id } = await queuedDeployment(dev, prod, 'Dev to Production')

    const unvalidated = await startRoute.POST(request(`/api/deployments/${id}/start`, 'POST', { confirmLabel: 'Production' }), ctx(id))
    expect(unvalidated.status).toBe(409)
    expect((await unvalidated.json()).reasons.map((r: { code: string }) => r.code)).toEqual(['validation_required'])

    const validated = await validateRoute.POST(request(`/api/deployments/${id}/validate`, 'POST', { testLevel: 'NoTestRun' }), ctx(id))
    expect(validated.status).toBe(202)
    // Production always validates with RunLocalTests (Req 9.3).
    expect((await validated.json()).deployment.validation.testLevel).toBe('RunLocalTests')
    const afterValidation = await waitFor(id, (d) => d.validation.status !== 'running')
    expect(afterValidation.validation).toMatchObject({ status: 'succeeded', testLevel: 'RunLocalTests', quickDeployEligible: true })

    const mismatch = await startRoute.POST(request(`/api/deployments/${id}/start`, 'POST', { confirmLabel: 'production' }), ctx(id))
    expect(mismatch.status).toBe(400)
    expect((await mismatch.json()).reasons.map((r: { code: string }) => r.code)).toEqual(['confirmation_mismatch'])
    expect((await getDeployment(id)).status).toBe('queued')

    const started = await startRoute.POST(request(`/api/deployments/${id}/start`, 'POST', { confirmLabel: 'Production' }), ctx(id))
    expect(started.status).toBe(202)
    const startBody = await started.json()
    // A successful production validation is quick-deploy eligible (Req 11.3).
    expect(startBody.plan).toBe('quick')
    expect(startBody.deployment.status).toBe('running')

    const finished = await waitFor(id, (d) => d.status !== 'running')
    expect(finished.status).toBe('succeeded')
    expect(existsSync(stagingDir(id))).toBe(false)
  })
})

describe('cancel end to end (Req 10.9)', () => {
  it('cancels a running deployment once a report says so', async () => {
    const { dev, qa } = await setUpEnvironments()
    const { id } = await queuedDeployment(dev, qa, 'To cancel')

    expect((await startRoute.POST(request(`/api/deployments/${id}/start`, 'POST', {}), ctx(id))).status).toBe(202)
    await advance(1000)

    const canceled = await cancelRoute.POST(request(`/api/deployments/${id}/cancel`, 'POST'), ctx(id))
    expect(canceled.status).toBe(202)
    expect((await canceled.json()).deployment.status).toBe('running')

    const finished = await waitFor(id, (d) => d.status !== 'running')
    expect(finished.status).toBe('canceled')
    expect(finished.steps.some((step) => step.state === 'canceled')).toBe(true)
    expect(existsSync(stagingDir(id))).toBe(false)
  })
})

describe('one running deployment per target (Req 10.11)', () => {
  it('refuses a second run on the same target and names the running deployment', async () => {
    const { dev, qa } = await setUpEnvironments()
    const first = await queuedDeployment(dev, qa, 'First')
    const second = await queuedDeployment(dev, qa, 'Second')

    expect((await startRoute.POST(request(`/api/deployments/${first.id}/start`, 'POST', {}), ctx(first.id))).status).toBe(202)
    const refused = await startRoute.POST(request(`/api/deployments/${second.id}/start`, 'POST', {}), ctx(second.id))
    expect(refused.status).toBe(409)
    const body = await refused.json()
    expect(body.runningDeployment).toMatchObject({ id: first.id, name: 'First' })
    expect(body.reasons).toEqual([{ code: 'target_busy', message: 'Another deployment (First) is running on QA.' }])
    expect((await getDeployment(second.id)).status).toBe('queued')

    // Once the first one finishes, the second one can start.
    expect((await waitFor(first.id, (d) => d.status !== 'running')).status).toBe('succeeded')
    expect((await startRoute.POST(request(`/api/deployments/${second.id}/start`, 'POST', {}), ctx(second.id))).status).toBe(202)
  })
})

describe('assistant chat round trip (Req 13.5)', () => {
  it('stores the user message and the reply, and returns both from GET /api/chats/[id]', async () => {
    const created = await chatsRoute.POST()
    expect(created.status).toBe(201)
    const { conversation } = await created.json()

    const message = { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'Deploy the login fix from Dev to QA' }] }
    const sent = await assistantRoute.POST(
      request('/api/assistant', 'POST', { conversationId: conversation.id, message }),
    )
    expect(sent.status).toBe(200)
    expect(stream.calls).toHaveLength(1)

    const loaded = await json<{ conversation: { title: string }; messages: { client_message_id: string; role: string; content: string }[] }>(
      chatRoute.GET(request(`/api/chats/${conversation.id}`), ctx(conversation.id)),
    )
    expect(loaded.messages.map((m) => [m.client_message_id, m.role, m.content])).toEqual([
      ['u1', 'user', 'Deploy the login fix from Dev to QA'],
      ['reply-1', 'assistant', 'Dev to QA is ready to validate.'],
    ])
    expect(loaded.conversation.title).toBe('Deploy the login fix from Dev to QA')
  })
})

describe('request guard (Req 1.5, 1.6)', () => {
  it('admits the local same-origin requests these tests send and rejects a foreign origin', () => {
    const guard = (req: Request) =>
      checkRequest({ method: req.method, host: req.headers.get('host'), origin: req.headers.get('origin'), port: PORT })
    expect(guard(request('/api/deployments', 'POST', { name: 'x' }))).toEqual({ ok: true })
    expect(guard(request('/api/orgs'))).toEqual({ ok: true })
    const foreign = new Request(`${BASE}/api/deployments`, {
      method: 'POST',
      headers: { host: HOST, origin: 'https://evil.example' },
    })
    expect(guard(foreign)).toMatchObject({ ok: false, status: 403 })
  })
})
