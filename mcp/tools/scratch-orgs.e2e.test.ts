// MCP scratch org tools (task 13.5; org-lifecycle R13.1, R13.8, R13.9, R13.10).
//
// - The committed catalog snapshot lists the seven scratch org tools and no
//   login, Dev Hub designation, or sandbox tool; get_org_operation does not
//   read sandbox operations either (R13.1, R13.9).
// - Idempotent creation replay, also after the creation finished (R13.8).
// - Agent_Activity_Log entries for each scratch org tool call (R13.10).
// - A sample-mode end-to-end run: an agent creates a scratch org, pushes a
//   Local_Project to it, runs Apex tests, and deletes it. Each step waits for
//   its Org_Operation to finish: the OrgOperationMonitor is ticked directly
//   with an injected clock (the sample gateway reports a creation Active on the
//   3rd read and a Test_Run Completed on the 2nd), and the push, which runs in
//   the background of this process, is awaited through the service's
//   `background` hook.
//
// Basic per-tool cases are in scratch-orgs.test.ts; the per-tool schema
// contract is in contract.test.ts.
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resetConfigForTests } from '@/lib/config'
import { createOrgRegistry } from '@/lib/environments/registry'
import type { ScratchCreateInput } from '@/lib/orgs/gateway'
import { createOrgOperationMonitor, POLL_MS, type OrgOperationMonitor } from '@/lib/orgs/operation-monitor'
import {
  SAMPLE_COVERAGE_PERCENT,
  SAMPLE_LOCAL_TEST_COUNT,
  SAMPLE_SCRATCH_READS_TO_ACTIVE,
  SAMPLE_TEST_READS_TO_COMPLETE,
  SampleLifecycleGateway,
} from '@/lib/orgs/sample-gateway'
import { createOrgLifecycleService, type OrgLifecycleService } from '@/lib/orgs/service'
import { createInProcessProjectLock } from '@/lib/projects/lock'
import { createMemoryCancellationStore, SampleOrgGateway } from '@/lib/salesforce/sample-gateway'
import { findSimulatedOrg, resetSimulatedOrgsForTests, SAMPLE_DEV_HUB_USERNAME } from '@/lib/salesforce/sample-orgs'
import { MemoryStorage } from '@/lib/storage/memory'
import { createAddresses } from '../addresses'
import { dispatch, type DispatchDeps, type DispatchExtra, type ToolCallResult } from '../pipeline'
import { createSessionLimiter } from '../rate-limit'
import type { McpServices } from '../services'
import type { AnyToolDefinition, ElicitationPort } from '../tool'
import { TOOL_CATALOG } from './index'
import { scratchOrgTools } from './scratch-orgs'

const START = Date.parse('2026-05-04T12:00:00.000Z')
const CLIENT = { name: 'claude-code', version: '1.2.3' }
const ALIAS = 'agent-feature'
const PROJECT = 'Feature App'
const addresses = createAddresses('http://127.0.0.1:3000')
const noElicit: ElicitationPort = { supported: false, request: () => Promise.reject(new Error('no elicitation')) }
const savedEnv = { source: process.env.OPENDEPLOY_ORG_SOURCE, dataDir: process.env.OPENDEPLOY_DATA_DIR }
const tools = new Map<string, AnyToolDefinition>(scratchOrgTools.map((tool) => [tool.name, tool]))

class CountingGateway extends SampleLifecycleGateway {
  creates: ScratchCreateInput[] = []
  override async startScratchCreate(input: ScratchCreateInput): Promise<{ jobId: string }> {
    this.creates.push(input)
    return super.startScratchCreate(input)
  }
}

type Operation = {
  id: string
  kind: string
  status: string
  target: string
  startedBy: string
  result: Record<string, unknown> | null
  error: string | null
  final: boolean
}

let clock: number
let storage: MemoryStorage
let gateway: CountingGateway
let orgs: OrgLifecycleService
let monitor: OrgOperationMonitor
let background: Promise<void>[]
let deps: DispatchDeps
let dataDir: string

function extra(): DispatchExtra {
  return {
    session: {
      id: 'session-e2e',
      transport: 'stdio',
      client: CLIENT,
      capabilities: undefined,
      limiter: createSessionLimiter({ now: () => clock }),
      elicit: noElicit,
    },
  }
}

function call(name: string, args: Record<string, unknown> = {}): Promise<ToolCallResult> {
  const tool = tools.get(name)
  if (!tool) throw new Error(`no scratch org tool ${name}`)
  return dispatch(tool, args, extra(), deps)
}

async function ok<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const result = await call(name, args)
  expect(result.isError, `${name}: ${JSON.stringify(result.structuredContent)}`).toBeUndefined()
  return result.structuredContent as T
}

async function errorCode(name: string, args: Record<string, unknown>): Promise<string> {
  const result = await call(name, args)
  expect(result.isError, `${name}: ${JSON.stringify(result.structuredContent)}`).toBe(true)
  return (result.structuredContent as { errorCode: string }).errorCode
}

const readOperation = async (operationId: string) => (await ok<{ operation: Operation }>('get_org_operation', { operationId })).operation

/**
 * Ticks the monitor, moving the clock by the poll spacing of `kind` between
 * ticks, until the operation is final. Returns the final view and the number
 * of ticks it took.
 */
async function pollUntilFinal(operationId: string, kind: 'scratch_create' | 'test_run'): Promise<{ operation: Operation; ticks: number }> {
  for (let ticks = 1; ticks <= 10; ticks++) {
    await monitor.tick()
    const operation = await readOperation(operationId)
    if (operation.final) return { operation, ticks }
    expect(operation.status).toBe('running')
    clock += POLL_MS[kind]
  }
  throw new Error(`${kind} ${operationId} did not finish`)
}

/** The sample Dev Hub, designated and saved as an Environment with `non-production`. */
async function designateHub(): Promise<void> {
  await storage.devHubs.set('sample', SAMPLE_DEV_HUB_USERNAME)
  const env = await storage.environments.create({ username: SAMPLE_DEV_HUB_USERNAME, alias: null, label: 'Hub', orgType: 'production', instanceUrl: null, mode: 'sample' })
  await storage.accessLevels.set('environment', env.id, 'non-production')
}

/** A Local_Project with one Apex class, at `non-production`. */
async function addProject(): Promise<void> {
  const root = path.join(dataDir, 'feature-app')
  const classes = path.join(root, 'force-app', 'main', 'default', 'classes')
  await mkdir(classes, { recursive: true })
  await writeFile(path.join(classes, 'Greeter.cls'), 'public class Greeter {}')
  await writeFile(path.join(classes, 'Greeter.cls-meta.xml'), '<ApexClass/>')
  const project = await storage.projects.create({ mode: 'sample', label: PROJECT, root, defaultPackageDir: 'force-app' })
  await storage.accessLevels.set('project', project.id, 'non-production')
}

/** Tool-call audit entries, oldest first. */
async function toolAudit() {
  const { items } = await storage.agentAudit.list({ limit: 100 })
  return items.filter((entry) => entry.kind === 'tool').reverse()
}

beforeEach(async () => {
  resetSimulatedOrgsForTests()
  clock = START
  background = []
  dataDir = await mkdtemp(path.join(tmpdir(), 'od-mcp-scratch-e2e-'))
  process.env.OPENDEPLOY_ORG_SOURCE = 'sample'
  process.env.OPENDEPLOY_DATA_DIR = dataDir
  resetConfigForTests()
  storage = new MemoryStorage()
  await storage.agentSettings.set({ enabled: true })
  const now = () => clock
  gateway = new CountingGateway({ now })
  const orgGateway = new SampleOrgGateway({ now, cancellations: createMemoryCancellationStore() })
  const registry = createOrgRegistry({ storage: () => storage, gateway: async () => orgGateway, mode: () => 'sample', now })
  const lock = createInProcessProjectLock()
  orgs = createOrgLifecycleService({
    gateway: async () => gateway,
    storage: () => storage,
    registry: () => registry,
    mode: () => 'sample',
    now,
    dataDir: () => dataDir,
    ownerId: () => 'owner-e2e:1',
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
    sweepOnStart: false,
    log: () => undefined,
  })
  deps = {
    storage: () => storage,
    mode: () => 'sample',
    now,
    services: () => ({ storage, orgs }) as unknown as McpServices,
    serviceAvailable: () => true,
    settingsAddress: () => addresses.agentAccessSettings(),
    outputCheck: 'throw',
    stderr: () => undefined,
  }
})

afterEach(async () => {
  monitor.stop()
  await Promise.all(background)
  resetSimulatedOrgsForTests()
  for (const [key, saved] of [['OPENDEPLOY_ORG_SOURCE', savedEnv.source], ['OPENDEPLOY_DATA_DIR', savedEnv.dataDir]] as const) {
    if (saved === undefined) delete process.env[key]
    else process.env[key] = saved
  }
  resetConfigForTests()
  await rm(dataDir, { recursive: true, force: true })
})

describe('catalog (R13.1, R13.9)', () => {
  const SCRATCH_TOOLS = ['get_dev_hub', 'list_scratch_orgs', 'create_scratch_org', 'delete_scratch_org', 'push_to_scratch_org', 'start_apex_tests', 'get_org_operation']
  const FORBIDDEN = /login|logout|auth|sandbox|designate|dev_?hub_(set|clear)|set_dev_hub|clear_dev_hub/

  it('the committed snapshot has the seven scratch org tools and no login, Dev Hub designation, or sandbox tool', () => {
    const snapshot = JSON.parse(readFileSync(path.join(__dirname, '..', 'catalog.snapshot.json'), 'utf8')) as { tools: string[]; errorCodes: string[] }
    expect(snapshot.tools).toEqual(TOOL_CATALOG.map((tool) => tool.name))
    for (const name of SCRATCH_TOOLS) expect(snapshot.tools).toContain(name)
    expect(snapshot.tools.filter((name) => FORBIDDEN.test(name))).toEqual([])
    expect(snapshot.errorCodes).toEqual(expect.arrayContaining(['devhub_not_saved', 'not_managed_scratch_org']))
  })

  it('no scratch org tool takes a sandbox or Dev Hub designation input', () => {
    for (const tool of scratchOrgTools) {
      const fields = Object.keys((tool.input as unknown as { shape: Record<string, unknown> }).shape)
      expect(fields.filter((field) => /sandbox|devHub|login/i.test(field)), tool.name).toEqual([])
    }
  })

  it('get_org_operation does not read sandbox operations', async () => {
    await designateHub()
    const sandbox = await storage.orgOperations.create({
      mode: 'sample',
      kind: 'sandbox_create',
      status: 'running',
      targetKey: 'sandbox:sample-prod:Feature',
      relatedKeys: [],
      targetLabel: 'Feature',
      params: {},
      actor: 'user',
    })
    expect(await errorCode('get_org_operation', { operationId: sandbox.id })).toBe('not_found')
  })
})

describe('idempotent creation (R13.8)', () => {
  it('replays the earlier Org_Operation for a repeated key, also after the creation finished, and never creates twice', async () => {
    await designateHub()
    const args = { alias: ALIAS, idempotencyKey: 'create-replay-1' }
    const first = (await ok<{ operation: Operation }>('create_scratch_org', args)).operation
    expect(first).toMatchObject({ kind: 'scratch_create', status: 'running', startedBy: 'agent', final: false })

    // An immediate retry.
    expect((await ok<{ operation: Operation }>('create_scratch_org', args)).operation.id).toBe(first.id)

    // A retry after the creation reached its Final_Status still starts nothing.
    const { operation: done } = await pollUntilFinal(first.id, 'scratch_create')
    expect(done.status).toBe('succeeded')
    expect((await ok<{ operation: Operation }>('create_scratch_org', args)).operation.id).toBe(first.id)

    expect(gateway.creates).toHaveLength(1)
    expect((await storage.orgOperations.list('sample')).filter((op) => op.kind === 'scratch_create')).toHaveLength(1)
    expect(await storage.managedScratchOrgs.list('sample')).toHaveLength(1)
  })

  it('refuses the same key with different arguments and starts nothing', async () => {
    await designateHub()
    await ok('create_scratch_org', { alias: ALIAS, idempotencyKey: 'create-replay-2' })
    expect(await errorCode('create_scratch_org', { alias: 'other-alias', idempotencyKey: 'create-replay-2' })).toBe('idempotency_conflict')
    expect(gateway.creates).toHaveLength(1)
  })

  it('starts a second creation for a new key', async () => {
    await designateHub()
    const a = (await ok<{ operation: Operation }>('create_scratch_org', { alias: 'first-org', idempotencyKey: 'key-a' })).operation
    const b = (await ok<{ operation: Operation }>('create_scratch_org', { alias: 'second-org', idempotencyKey: 'key-b' })).operation
    expect(b.id).not.toBe(a.id)
    expect(gateway.creates.map((input) => input.alias)).toEqual(['first-org', 'second-org'])
  })
})

describe('audit (R13.10)', () => {
  it('records each scratch org tool call with its tool, category, session, client, and outcome', async () => {
    await designateHub()
    await ok('get_dev_hub')
    const created = (await ok<{ operation: Operation }>('create_scratch_org', { alias: ALIAS, idempotencyKey: 'audit-1' })).operation
    await ok('create_scratch_org', { alias: ALIAS, idempotencyKey: 'audit-1' })
    await ok('get_org_operation', { operationId: created.id })
    expect(await errorCode('delete_scratch_org', { org: 'stranger@example.com' })).toBe('not_managed_scratch_org')
    expect(await errorCode('create_scratch_org', { alias: ALIAS })).toBe('invalid_input')

    const entries = await toolAudit()
    expect(entries.map((entry) => [entry.toolName, entry.category, entry.outcome, entry.errorCode])).toEqual([
      ['get_dev_hub', 'read', 'ok', null],
      ['create_scratch_org', 'scratch-org-write', 'ok', null],
      ['create_scratch_org', 'scratch-org-write', 'replayed', null],
      ['get_org_operation', 'read', 'ok', null],
      ['delete_scratch_org', 'scratch-org-write', 'denied', 'not_managed_scratch_org'],
      // The pipeline records every call refused before the handler runs as denied.
      ['create_scratch_org', 'scratch-org-write', 'denied', 'invalid_input'],
    ])
    for (const entry of entries) {
      expect(entry).toMatchObject({ sessionId: 'session-e2e', clientName: CLIENT.name, clientVersion: CLIENT.version, transport: 'stdio' })
    }
  })
})

describe('sample-mode end-to-end (R13.1, R13.8, R13.10)', () => {
  it('an agent creates a scratch org, pushes a project, runs Apex tests, and deletes the org, waiting for each step', async () => {
    await designateHub()
    await addProject()

    const hub = await ok<{ available: boolean; quota: { active: { remaining: number }; canCreate: boolean } }>('get_dev_hub')
    expect(hub).toMatchObject({ available: true, quota: { canCreate: true } })
    const activeBefore = hub.quota.active.remaining

    // 1. Create, and wait for the monitor to finish the creation.
    const started = (await ok<{ operation: Operation }>('create_scratch_org', { alias: ALIAS, durationDays: 1, idempotencyKey: 'e2e-create' })).operation
    expect(started).toMatchObject({ kind: 'scratch_create', status: 'running', target: ALIAS, startedBy: 'agent' })
    const created = await pollUntilFinal(started.id, 'scratch_create')
    expect(created.ticks).toBe(SAMPLE_SCRATCH_READS_TO_ACTIVE)
    expect(created.operation, JSON.stringify(created.operation)).toMatchObject({ status: 'succeeded', error: null })
    const username = created.operation.result?.username as string
    expect(username).toMatch(/@opendeploy-scratch\.sample$/)
    expect(findSimulatedOrg(username)).toMatchObject({ alias: ALIAS, isScratch: true })

    const listed = await ok<{ scratchOrgs: { username: string; alias: string | null; managed: boolean }[] }>('list_scratch_orgs')
    expect(listed.scratchOrgs.find((org) => org.username === username)).toMatchObject({ alias: ALIAS, managed: true })
    const afterCreate = await ok<{ quota: { active: { remaining: number } } }>('get_dev_hub', { refreshQuota: true })
    expect(afterCreate.quota.active.remaining).toBe(activeBefore - 1)

    // 2. Push the project to the new org, and wait for the background push.
    const push = (await ok<{ operation: Operation }>('push_to_scratch_org', { project: PROJECT, org: ALIAS })).operation
    expect(push).toMatchObject({ kind: 'push', status: 'running', startedBy: 'agent' })
    await Promise.all(background)
    const pushed = await readOperation(push.id)
    expect(pushed, JSON.stringify(pushed)).toMatchObject({ status: 'succeeded', final: true })
    expect(pushed.result?.deployed).toEqual([expect.objectContaining({ type: 'ApexClass', fullName: 'Greeter', state: 'Created' })])

    // 3. Run the Apex tests, and wait for the monitor to read the result.
    const tests = (await ok<{ operation: Operation }>('start_apex_tests', { org: ALIAS })).operation
    expect(tests).toMatchObject({ kind: 'test_run', status: 'running', startedBy: 'agent' })
    const tested = await pollUntilFinal(tests.id, 'test_run')
    expect(tested.ticks).toBe(SAMPLE_TEST_READS_TO_COMPLETE)
    expect(tested.operation, JSON.stringify(tested.operation)).toMatchObject({
      status: 'succeeded',
      error: null,
      result: { passed: SAMPLE_LOCAL_TEST_COUNT, failed: 0, skipped: 0, coveragePercent: SAMPLE_COVERAGE_PERCENT, failures: [] },
    })

    // 4. Delete the org.
    const deleted = await ok<{ username: string; method: string; operationId: string }>('delete_scratch_org', { org: ALIAS, idempotencyKey: 'e2e-delete' })
    expect(deleted).toMatchObject({ username, method: 'cli' })
    expect(await readOperation(deleted.operationId)).toMatchObject({ kind: 'scratch_delete', status: 'succeeded', startedBy: 'agent' })
    expect(findSimulatedOrg(username)).toBeNull()
    const managed = await storage.managedScratchOrgs.list('sample')
    expect(managed.find((row) => row.username === username)?.deletedAt).toEqual(expect.any(String))
    const listedAfter = await ok<{ scratchOrgs: { username: string }[] }>('list_scratch_orgs')
    expect(listedAfter.scratchOrgs.map((org) => org.username)).not.toContain(username)
    const afterDelete = await ok<{ quota: { active: { remaining: number } } }>('get_dev_hub', { refreshQuota: true })
    expect(afterDelete.quota.active.remaining).toBe(activeBefore)

    // The org is no longer managed: the agent cannot push to it any more (R13.6).
    expect(await errorCode('push_to_scratch_org', { project: PROJECT, org: ALIAS })).toBe('not_managed_scratch_org')

    // Every call is in the Agent_Activity_Log, in order (R13.10).
    expect((await toolAudit()).map((entry) => [entry.toolName, entry.outcome])).toEqual([
      ['get_dev_hub', 'ok'],
      ['create_scratch_org', 'ok'],
      ...Array.from({ length: SAMPLE_SCRATCH_READS_TO_ACTIVE }, () => ['get_org_operation', 'ok']),
      ['list_scratch_orgs', 'ok'],
      ['get_dev_hub', 'ok'],
      ['push_to_scratch_org', 'ok'],
      ['get_org_operation', 'ok'],
      ['start_apex_tests', 'ok'],
      ...Array.from({ length: SAMPLE_TEST_READS_TO_COMPLETE }, () => ['get_org_operation', 'ok']),
      ['delete_scratch_org', 'ok'],
      ['get_org_operation', 'ok'],
      ['list_scratch_orgs', 'ok'],
      ['get_dev_hub', 'ok'],
      ['push_to_scratch_org', 'denied'],
    ])
  })
})
