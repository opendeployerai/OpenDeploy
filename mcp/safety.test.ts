// Safety rules through the in-process harness (task 18.7; R8.2, R8.5, R8.7,
// R18.2, R18.3, R20.5, R27.1, R27.2, R28.8).
//
// - Idempotency_Key replay (one execution, same result) and conflict.
// - Each per-session limit: 4 calls at a time, 2 waits at a time, 30 mutating
//   calls a minute, each refused with `rate_limited` and `retryAfterSeconds`.
// - A read, a non-production write, and a production write at each
//   Agent_Access_Level.
// - Elicitation_Approval with a fake client that always answers the label:
//   it approves only while the switch is on.
// - The Deployment_Assistant keeps its tools and behavior, and the screens' API
//   routes behave the same, whatever Agent_Access and the levels are.
import { z } from 'zod'
import { afterEach, describe, expect, it, vi } from 'vitest'

import * as environmentsRoute from '@/app/api/environments/route'
import * as changesRoute from '@/app/api/environments/[id]/changes/route'
import * as deploymentsRoute from '@/app/api/deployments/route'
import * as selectionRoute from '@/app/api/deployments/[id]/selection/route'
import * as validateRoute from '@/app/api/deployments/[id]/validate/route'
import * as queueRoute from '@/app/api/deployments/[id]/queue/route'
import * as startRoute from '@/app/api/deployments/[id]/start/route'
import { createAssistantActions, createDeploymentAssistant } from '@/lib/deployment-assistant'
import { SAMPLE_RUN_DURATION_MS } from '@/lib/salesforce/sample-gateway'
import type { AgentAccessLevel } from '@/lib/storage/types'

import { LIMITS } from './rate-limit'
import { getMcpServices } from './services'
import { createTestHarness, type ElicitationResponder, type Json, type TestHarness, type ToolAnswer } from './testing/harness'

vi.mock('@/lib/salesforce/cli-runner', async (orig) => (await import('@/mcp/testing/runner-spies')).spyCliRunnerModule(await orig()))
vi.mock('@/lib/git/runner', async (orig) => (await import('@/mcp/testing/runner-spies')).spyGitRunnerModule(await orig()))

const TIMEOUT = 300_000
const RUN = SAMPLE_RUN_DURATION_MS + 5_000
const BASE = 'http://127.0.0.1:3000'

let h: TestHarness | null = null

afterEach(async () => {
  await h?.dispose()
  h = null
}, TIMEOUT)

async function harness(options: Partial<Parameters<typeof createTestHarness>[0]> = {}): Promise<TestHarness> {
  h = await createTestHarness({ mode: 'sample', seed: 'environments', ...options })
  return h
}

function valueOf(answer: ToolAnswer): Json {
  expect(answer, JSON.stringify(answer.ok ? answer.value : answer.error)).toMatchObject({ ok: true })
  return (answer as { value: Json }).value
}

function errorOf(answer: ToolAnswer): Json {
  expect(answer.ok, JSON.stringify(answer.ok ? answer.value : answer.error)).toBe(false)
  return (answer as { error: Json }).error
}

async function changeIds(t: TestHarness): Promise<string[]> {
  const listed = valueOf(await t.callTool('list_changes', { environment: 'Dev' }))
  return (listed.items as Json[]).filter((c) => c.kind !== 'deleted').slice(0, 2).map((c) => c.id as string)
}

/** A draft from Dev to `target` with two changes selected. */
async function draft(t: TestHarness, target: string, name = `To ${target}`): Promise<string> {
  const created = valueOf(await t.callTool('create_deployment', { name, target, source: { environment: 'Dev' } }))
  const deploymentId = created.deploymentId as string
  valueOf(await t.callTool('select_changes', { deploymentId, changeIds: await changeIds(t) }))
  return deploymentId
}

/** A draft whose Check_Only_Validation of the current selection succeeded. */
async function validated(t: TestHarness, target: string, name?: string): Promise<string> {
  const deploymentId = await draft(t, target, name)
  valueOf(await t.callTool('validate_deployment', { deploymentId }))
  await t.advance(RUN)
  expect((await t.storage.deployments.get(deploymentId))?.validation.status).toBe('succeeded')
  return deploymentId
}

async function setAllLevels(t: TestHarness, level: AgentAccessLevel): Promise<void> {
  for (const env of await t.storage.environments.list()) await t.storage.accessLevels.set('environment', env.id, level)
  for (const project of await t.storage.projects.list({ mode: 'sample' })) await t.storage.accessLevels.set('project', project.id, level)
}

/** Resolves once `check` is true, polling on real timers (only Date is faked). */
async function until(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`timed out waiting for ${what}`)
}

// --- Idempotency (R18.2, R18.3) ---------------------------------------------------

describe('Idempotency_Key', () => {
  it(
    'replays the first result for the same key and arguments, and refuses other arguments with idempotency_conflict',
    async () => {
      const t = await harness()
      const args = { name: 'Once', target: 'QA', source: { environment: 'Dev' }, idempotencyKey: 'retry-1' }
      const before = (await t.storage.deployments.list({ mode: 'sample' })).length

      const first = valueOf(await t.callTool('create_deployment', args))
      const replay = valueOf(await t.callTool('create_deployment', args))
      expect(replay).toEqual(first)
      expect((await t.storage.deployments.list({ mode: 'sample' })).length).toBe(before + 1)

      const conflict = errorOf(await t.callTool('create_deployment', { ...args, name: 'Twice' }))
      expect(conflict.errorCode).toBe('idempotency_conflict')
      expect((await t.storage.deployments.list({ mode: 'sample' })).length).toBe(before + 1)
    },
    TIMEOUT,
  )
})

// --- Rate limits (R20.1 to R20.3, R20.5) -------------------------------------------

describe('rate limits', () => {
  it(
    `refuses a call past ${LIMITS.concurrentCalls} at a time with rate_limited and retryAfterSeconds`,
    async () => {
      const t = await harness()
      let open!: () => void
      const gate = new Promise<void>((resolve) => (open = resolve))
      const deployments = t.storage.deployments
      const realList = deployments.list.bind(deployments)
      let entered = 0
      vi.spyOn(deployments, 'list').mockImplementation(async (...args: Parameters<typeof realList>) => {
        entered += 1
        await gate
        return realList(...args)
      })

      const held = Array.from({ length: LIMITS.concurrentCalls }, () => t.callTool('list_deployments'))
      await until(() => entered === LIMITS.concurrentCalls, 'the held calls to reach their handlers')

      const refused = errorOf(await t.callTool('list_deployments'))
      expect(refused).toMatchObject({ errorCode: 'rate_limited', details: { limit: 'calls', retryAfterSeconds: 1 } })
      expect(entered).toBe(LIMITS.concurrentCalls)

      open()
      for (const answer of await Promise.all(held)) valueOf(answer)
      vi.mocked(deployments.list).mockRestore()
      valueOf(await t.callTool('list_deployments'))
    },
    TIMEOUT,
  )

  it(
    `refuses a wait_for_job past ${LIMITS.concurrentWaits} at a time with rate_limited and retryAfterSeconds`,
    async () => {
      const t = await harness()
      const deploymentId = await draft(t, 'QA')
      const jobId = valueOf(await t.callTool('validate_deployment', { deploymentId })).jobId as string

      const jobs = getMcpServices().jobs
      const realWait = jobs.wait.bind(jobs)
      let waiting = 0
      vi.spyOn(jobs, 'wait').mockImplementation((...args: Parameters<typeof realWait>) => {
        waiting += 1
        return realWait(...args)
      })

      // The fake clock does not move, so these waits stay open until aborted.
      const aborts = Array.from({ length: LIMITS.concurrentWaits }, () => new AbortController())
      const held = aborts.map((ac) =>
        t.client.callTool({ name: 'wait_for_job', arguments: { jobId, timeoutSeconds: 120 } }, undefined, { signal: ac.signal }).catch(() => 'aborted'),
      )
      await until(() => waiting === LIMITS.concurrentWaits, 'the held waits to start')

      const refused = errorOf(await t.callTool('wait_for_job', { jobId, timeoutSeconds: 120 }))
      expect(refused).toMatchObject({ errorCode: 'rate_limited', details: { limit: 'waits', retryAfterSeconds: 1 } })
      expect(waiting).toBe(LIMITS.concurrentWaits)

      // Waits have their own counter: an ordinary call still runs.
      valueOf(await t.callTool('get_job', { jobId }))

      for (const ac of aborts) ac.abort()
      expect(await Promise.all(held)).toEqual(aborts.map(() => 'aborted'))
    },
    TIMEOUT,
  )

  it(
    `refuses the mutating call past ${LIMITS.mutatingPerMinute} a minute with rate_limited and retryAfterSeconds`,
    async () => {
      const t = await harness()
      const ids = await changeIds(t)
      const created = valueOf(await t.callTool('create_deployment', { name: 'Busy', target: 'QA', source: { environment: 'Dev' } }))
      const deploymentId = created.deploymentId as string
      // create_deployment was the first mutating call of the window.
      for (let i = 1; i < LIMITS.mutatingPerMinute; i++) {
        valueOf(await t.callTool('select_changes', { deploymentId, changeIds: i % 2 === 0 ? ids : ids.slice(0, 1) }))
      }

      const refused = errorOf(await t.callTool('select_changes', { deploymentId, changeIds: ids }))
      expect(refused).toMatchObject({ errorCode: 'rate_limited', details: { limit: 'mutations', retryAfterSeconds: 60 } })
      // Reads are not counted against the window.
      valueOf(await t.callTool('get_deployment', { deploymentId }))

      await t.advance(60_000)
      valueOf(await t.callTool('select_changes', { deploymentId, changeIds: ids }))
    },
    TIMEOUT,
  )
})

// --- Permission refusals at each Agent_Access_Level (R6, R28.8) ----------------------

describe('permission refusals at each Agent_Access_Level', () => {
  it(
    'answers a read, a non-production write, and a production write as each level allows',
    async () => {
      const t = await harness()
      const prodId = await validated(t, 'Production')
      const qaForNonProd = await draft(t, 'QA', 'QA at non-production')
      const qaForFull = await draft(t, 'QA', 'QA at full')

      const read = () => t.callTool('list_changes', { environment: 'Dev' })
      const nonProdWrite = (deploymentId: string) => t.callTool('validate_deployment', { deploymentId })
      const prodWrite = () => t.callTool('deploy', { deploymentId: prodId })
      const approvals = async () => (await getMcpServices().approvals.list()).length

      await setAllLevels(t, 'off')
      expect(errorOf(await read()).errorCode).toBe('not_found')
      expect(errorOf(await nonProdWrite(qaForNonProd)).errorCode).toBe('not_found')
      expect(errorOf(await prodWrite()).errorCode).toBe('not_found')

      await setAllLevels(t, 'read-only')
      valueOf(await read())
      expect(errorOf(await nonProdWrite(qaForNonProd)).errorCode).toBe('permission_denied')
      expect(errorOf(await prodWrite()).errorCode).toBe('permission_denied')

      await setAllLevels(t, 'non-production')
      valueOf(await read())
      expect(valueOf(await nonProdWrite(qaForNonProd)).jobId).toEqual(expect.any(String))
      await t.advance(RUN)
      expect(errorOf(await prodWrite()).errorCode).toBe('permission_denied')
      expect(await approvals()).toBe(0)

      await setAllLevels(t, 'full-with-approval')
      valueOf(await read())
      expect(valueOf(await nonProdWrite(qaForFull)).jobId).toEqual(expect.any(String))
      await t.advance(RUN)
      const deployed = valueOf(await prodWrite())
      expect(deployed).toMatchObject({ status: 'awaiting_approval', approval: { status: 'pending' } })
      expect(await approvals()).toBe(1)
      expect((await t.storage.deployments.get(prodId))?.status).toBe('queued')
    },
    TIMEOUT,
  )
})

// --- Elicitation_Approval (R8.2, R8.5, R8.7) -----------------------------------------

describe('Elicitation_Approval with a fake client that always answers the label', () => {
  it(
    'approves through elicitation only while the switch is on, and offers no approval tool',
    async () => {
      const asked: Json[] = []
      const responder: ElicitationResponder = (params) => {
        asked.push(params as Json)
        return { action: 'accept', content: { label: 'Production' } }
      }
      const t = await harness({ elicitationResponder: responder })

      // R8.7: no tool approves, rejects, or answers; the approval tools only read or withdraw.
      const tools = (await t.listTools()).tools
      expect(tools.filter((tool) => /(^|_)(approve|reject|answer|confirm)/i.test(tool.name)).map((tool) => tool.name)).toEqual([])
      const approvalWriters = tools.filter((tool) => /approval/i.test(tool.name) && tool.annotations?.readOnlyHint !== true)
      expect(approvalWriters.every((tool) => tool.name.startsWith('cancel_')), approvalWriters.map((tool) => tool.name).join()).toBe(true)

      // On: the label answer approves, and the channel is recorded.
      await t.storage.agentSettings.set({ elicitationApproval: true })
      const onId = await validated(t, 'Production', 'Elicited')
      const on = valueOf(await t.callTool('deploy', { deploymentId: onId }))
      expect(asked).toHaveLength(1)
      expect(JSON.stringify(asked[0])).toContain('Production')
      const onApproval = await getMcpServices().approvals.get(on.approval.id as string)
      expect(onApproval).toMatchObject({ approverChannel: 'mcp-elicitation' })
      expect(['approved', 'consumed']).toContain(onApproval?.status)
      await t.advance(RUN)
      expect((await t.storage.deployments.get(onId))?.status).toBe('succeeded')

      // Off: no elicitation request; the approval waits for the UI.
      await t.storage.agentSettings.set({ elicitationApproval: false })
      const offId = await validated(t, 'Production', 'Not elicited')
      const off = valueOf(await t.callTool('deploy', { deploymentId: offId }))
      expect(asked).toHaveLength(1)
      expect(off).toMatchObject({ status: 'awaiting_approval', approval: { status: 'pending' } })
      expect(off.address).toContain(`/approvals/${off.approval.id}`)
      expect((await t.storage.deployments.get(offId))?.status).toBe('queued')
    },
    TIMEOUT,
  )
})

// --- The Deployment_Assistant and the screens (R27.1, R27.2) ------------------------

type Config = { name: string; agentAccess: boolean; accessLevel: AgentAccessLevel }
const CONFIGS: Config[] = [
  { name: 'Agent_Access on, levels full-with-approval', agentAccess: true, accessLevel: 'full-with-approval' },
  { name: 'Agent_Access on, every level off', agentAccess: true, accessLevel: 'off' },
  { name: 'Agent_Access off', agentAccess: false, accessLevel: 'full-with-approval' },
]

const stubModel = { specificationVersion: 'v3', provider: 'stub', modelId: 'stub' } as never

describe('the Deployment_Assistant ignores Agent_Access and Agent_Access_Levels', () => {
  /** Tool names, descriptions, and input schemas of a freshly built assistant. */
  function toolSet(): Json {
    const agent = createDeploymentAssistant({ model: stubModel })
    const tools = (agent as unknown as { tools: Record<string, { description?: string; inputSchema: z.ZodType }> }).tools
    return Object.fromEntries(
      Object.entries(tools).map(([name, tool]) => [name, { description: tool.description, input: z.toJSONSchema(tool.inputSchema) }]),
    )
  }

  /** What the assistant can do: non-production deploys start, production ones wait for the review screen. */
  async function behavior(t: TestHarness): Promise<Json> {
    const a = createAssistantActions()
    const envs = (await a.listEnvironments()) as Json
    const listed = (await a.listChanges({ environment: 'Dev' })) as Json
    const ids = (listed.changes as Json[]).filter((c) => c.kind !== 'deleted').slice(0, 2).map((c) => c.id as string)
    const run = async (target: string) => {
      const created = (await a.createDeployment({ name: `Assistant to ${target}`, source: 'Dev', target })) as Json
      const id = created.deployment.id as string
      const selected = (await a.selectChanges({ deploymentId: id, changeIds: ids })) as Json
      const result = (await a.validateAndDeploy({ deploymentId: id })) as Json
      return { selected: selected.selectedChanges, started: result.started, deployed: result.deployed ?? null, needsConfirmation: result.needsConfirmation ?? null, error: result.error ?? null }
    }
    const qa = await run('QA')
    const prod = await run('Production')
    await t.advance(RUN)
    return {
      labels: (envs.environments as Json[]).map((e) => e.label),
      qa,
      prod,
      approvals: (await getMcpServices().approvals.list()).length,
      statuses: (await t.storage.deployments.list({ mode: 'sample' })).map((d) => [d.name, d.status, d.validation.status]),
    }
  }

  it(
    'keeps the same tool set and the same permissions with Agent_Access on and off and every level off',
    async () => {
      const results: Json[] = []
      for (const config of CONFIGS) {
        const t = await harness({ agentAccess: config.agentAccess, accessLevel: config.accessLevel })
        results.push({ tools: toolSet(), behavior: await behavior(t) })
        await t.dispose()
        h = null
      }
      const [first, ...rest] = results
      expect(Object.keys(first.tools).length).toBeGreaterThan(0)
      expect(first.behavior.qa).toMatchObject({ started: true, error: null })
      expect(first.behavior.prod).toMatchObject({ started: false, deployed: false, needsConfirmation: true })
      expect(first.behavior.approvals).toBe(0)
      for (const other of rest) expect(other).toEqual(first)
    },
    TIMEOUT,
  )
})

describe("the screens' API routes ignore Agent_Access_Levels", () => {
  const ctx = (id: string) => ({ params: Promise.resolve({ id }) })
  const json = (pathname: string, body?: unknown, method = 'POST') =>
    new Request(`${BASE}${pathname}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  const read = async (response: Response) => ({ status: response.status, body: (await response.json()) as Json })

  /** Lists, creates, validates, and starts a production deployment with the typed label, as the screens do. */
  async function screens(t: TestHarness): Promise<Json> {
    const envs = await read(await environmentsRoute.GET(new Request(`${BASE}/api/environments`)))
    const byLabel = new Map((envs.body.environments as Json[]).map((e) => [e.label as string, e.id as string]))
    const dev = byLabel.get('Dev')!
    const prod = byLabel.get('Production')!
    const listedBefore = await read(await deploymentsRoute.GET())

    const created = await read(await deploymentsRoute.POST(json('/api/deployments', { name: 'Screens', sourceEnvId: dev, targetEnvId: prod })))
    const id = created.body.deployment.id as string
    const changes = await read(await changesRoute.GET(new Request(`${BASE}/api/environments/${dev}/changes`), ctx(dev)))
    const ids = (changes.body.changes as Json[]).filter((c) => c.kind !== 'deleted').slice(0, 2).map((c) => c.id as string)
    const selected = await read(await selectionRoute.PUT(json(`/api/deployments/${id}/selection`, { changeIds: ids }, 'PUT'), ctx(id)))
    const validatedRun = await read(await validateRoute.POST(json(`/api/deployments/${id}/validate`, {}), ctx(id)))
    await t.advance(RUN)
    const queued = await read(await queueRoute.POST(json(`/api/deployments/${id}/queue`), ctx(id)))
    const wrongLabel = await read(await startRoute.POST(json(`/api/deployments/${id}/start`, { confirmLabel: 'production' }), ctx(id)))
    const started = await read(await startRoute.POST(json(`/api/deployments/${id}/start`, { confirmLabel: 'Production' }), ctx(id)))
    await t.advance(RUN)
    const listedAfter = await read(await deploymentsRoute.GET())

    return {
      environments: { status: envs.status, labels: [...byLabel.keys()] },
      listedBefore: { status: listedBefore.status, count: (listedBefore.body.deployments as Json[]).length },
      created: created.status,
      selected: selected.status,
      validated: validatedRun.status,
      queued: queued.status,
      wrongLabel: wrongLabel.status,
      started: { status: started.status, deployment: started.body.deployment?.status },
      listedAfter: { status: listedAfter.status, statuses: (listedAfter.body.deployments as Json[]).map((d) => d.status) },
      approvals: (await getMcpServices().approvals.list()).length,
    }
  }

  it(
    'behaves the same with every level off and Agent_Access on as with every level on',
    async () => {
      const results: Json[] = []
      for (const accessLevel of ['full-with-approval', 'off'] as const) {
        const t = await harness({ agentAccess: true, accessLevel })
        results.push(await screens(t))
        await t.dispose()
        h = null
      }
      const [on, off] = results
      expect(on).toMatchObject({
        environments: { status: 200 },
        created: 201,
        selected: 200,
        validated: 202,
        queued: 200,
        started: { status: 202 },
        listedAfter: { status: 200, statuses: ['succeeded'] },
        approvals: 0,
      })
      expect(on.wrongLabel).toBeGreaterThanOrEqual(400)
      expect(on.environments.labels).toEqual(expect.arrayContaining(['Dev', 'QA', 'UAT', 'Production']))
      expect(off).toEqual(on)
    },
    TIMEOUT,
  )
})
