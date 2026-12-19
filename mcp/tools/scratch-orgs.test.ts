// Scratch org tools through the dispatch pipeline (org-lifecycle R13.1, R13.2,
// R13.8, R13.9, R13.10), over a real OrgLifecycleService on MemoryStorage with
// the sample gateways. The full MCP suite, including the end-to-end flow, is in
// task 13.5.
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resetConfigForTests } from '@/lib/config'
import { createOrgRegistry } from '@/lib/environments/registry'
import type { ScratchCreateInput } from '@/lib/orgs/gateway'
import { SampleLifecycleGateway } from '@/lib/orgs/sample-gateway'
import { createOrgLifecycleService } from '@/lib/orgs/service'
import { createMemoryCancellationStore, SampleOrgGateway } from '@/lib/salesforce/sample-gateway'
import { resetSimulatedOrgsForTests, SAMPLE_DEV_HUB_USERNAME } from '@/lib/salesforce/sample-orgs'
import { MemoryStorage } from '@/lib/storage/memory'
import type { AgentAccessLevel } from '../access/levels'
import { createAddresses } from '../addresses'
import { dispatch, type DispatchDeps, type DispatchExtra, type ToolCallResult } from '../pipeline'
import { createSessionLimiter } from '../rate-limit'
import type { McpServices } from '../services'
import type { ElicitationPort } from '../tool'
import { TOOL_CATALOG } from './index'
import { createScratchOrg, deleteScratchOrg, getDevHub, getOrgOperation, listScratchOrgs, scratchOrgTools } from './scratch-orgs'

const CLIENT = { name: 'claude-code', version: '1.2.3' }
const addresses = createAddresses('http://127.0.0.1:3000')
const noElicit: ElicitationPort = { supported: false, request: () => Promise.reject(new Error('no elicitation')) }
const savedEnv = { source: process.env.OPENDEPLOY_ORG_SOURCE, dataDir: process.env.OPENDEPLOY_DATA_DIR }

let quotaReads = 0
let scratchListReads = 0

class RecordingGateway extends SampleLifecycleGateway {
  creates: ScratchCreateInput[] = []
  override async readQuota(devHub: string) {
    quotaReads += 1
    return super.readQuota(devHub)
  }
  override async listActiveScratchOrgs(devHub: string) {
    scratchListReads += 1
    return super.listActiveScratchOrgs(devHub)
  }
  override async startScratchCreate(input: ScratchCreateInput): Promise<{ jobId: string }> {
    this.creates.push(input)
    return super.startScratchCreate(input)
  }
}

let storage: MemoryStorage
let gateway: RecordingGateway
let deps: DispatchDeps
let dataDir: string

function extra(): DispatchExtra {
  return {
    session: {
      id: 'session-1',
      transport: 'stdio',
      client: CLIENT,
      capabilities: undefined,
      limiter: createSessionLimiter({ now: Date.now }),
      elicit: noElicit,
    },
  }
}

function value<T>(result: ToolCallResult): T {
  expect(result.isError, JSON.stringify(result.structuredContent)).toBeUndefined()
  return result.structuredContent as T
}

function errorCode(result: ToolCallResult): string {
  expect(result.isError).toBe(true)
  return (result.structuredContent as { errorCode: string }).errorCode
}

/** Designates the sample Dev Hub and, unless `save` is false, saves it as an Environment at `level`. */
async function designateHub(level: AgentAccessLevel = 'non-production', save = true) {
  await storage.devHubs.set('sample', SAMPLE_DEV_HUB_USERNAME)
  if (!save) return
  const env = await storage.environments.create({ username: SAMPLE_DEV_HUB_USERNAME, alias: null, label: 'Hub', orgType: 'production', instanceUrl: null, mode: 'sample' })
  await storage.accessLevels.set('environment', env.id, level)
}

beforeEach(async () => {
  resetSimulatedOrgsForTests()
  dataDir = await mkdtemp(path.join(tmpdir(), 'od-mcp-scratch-'))
  process.env.OPENDEPLOY_ORG_SOURCE = 'sample'
  process.env.OPENDEPLOY_DATA_DIR = dataDir
  resetConfigForTests()
  storage = new MemoryStorage()
  await storage.agentSettings.set({ enabled: true })
  quotaReads = 0
  scratchListReads = 0
  gateway = new RecordingGateway({ now: Date.now })
  const orgGateway = new SampleOrgGateway({ now: Date.now, cancellations: createMemoryCancellationStore() })
  const registry = createOrgRegistry({ storage: () => storage, gateway: async () => orgGateway, mode: () => 'sample', now: Date.now })
  const orgs = createOrgLifecycleService({
    gateway: async () => gateway,
    storage: () => storage,
    registry: () => registry,
    mode: () => 'sample',
    now: Date.now,
    dataDir: () => dataDir,
    ownerId: () => 'owner-test:1',
  })
  deps = {
    storage: () => storage,
    mode: () => 'sample',
    services: () => ({ storage, orgs }) as unknown as McpServices,
    serviceAvailable: () => true,
    settingsAddress: () => addresses.agentAccessSettings(),
    outputCheck: 'throw',
    stderr: () => undefined,
  }
})

afterEach(async () => {
  resetSimulatedOrgsForTests()
  for (const [key, saved] of [['OPENDEPLOY_ORG_SOURCE', savedEnv.source], ['OPENDEPLOY_DATA_DIR', savedEnv.dataDir]] as const) {
    if (saved === undefined) delete process.env[key]
    else process.env[key] = saved
  }
  resetConfigForTests()
  await rm(dataDir, { recursive: true, force: true })
})

describe('catalog', () => {
  it('registers the seven scratch org tools and no login, Dev Hub designation, or sandbox tool (R13.1, R13.9)', () => {
    const names = scratchOrgTools.map((tool) => tool.name)
    expect(names).toEqual(['get_dev_hub', 'list_scratch_orgs', 'create_scratch_org', 'delete_scratch_org', 'push_to_scratch_org', 'start_apex_tests', 'get_org_operation'])
    for (const name of names) expect(TOOL_CATALOG.map((tool) => tool.name)).toContain(name)
    expect(TOOL_CATALOG.filter((tool) => /login|sandbox|designate/.test(tool.name))).toEqual([])
    for (const tool of scratchOrgTools) {
      expect(tool.group).toBe('org')
      expect(tool.category).toBe(tool.annotations.readOnlyHint ? 'read' : 'scratch-org-write')
      expect(tool.description).toMatch(/Cannot start an Approval_Request/)
    }
    expect(deleteScratchOrg.annotations).toMatchObject({ destructiveHint: true, idempotentHint: true })
    expect(createScratchOrg.annotations).toMatchObject({ readOnlyHint: false, idempotentHint: false, openWorldHint: true })
  })
})

describe('gate', () => {
  it('refuses every scratch org tool while the Dev Hub is not saved as an Environment (R13.3)', async () => {
    await designateHub('non-production', false)
    expect(errorCode(await dispatch(getDevHub, {}, extra(), deps))).toBe('devhub_not_saved')
    expect(errorCode(await dispatch(listScratchOrgs, {}, extra(), deps))).toBe('devhub_not_saved')
  })

  it('refuses to delete a scratch org OpenDeployer did not create (R13.6)', async () => {
    await designateHub()
    const result = await dispatch(deleteScratchOrg, { org: 'stranger@example.com', idempotencyKey: 'del-1' }, extra(), deps)
    expect(errorCode(result)).toBe('not_managed_scratch_org')
  })
})

describe('get_dev_hub', () => {
  it('returns the Dev Hub, its label, and its quota through the service (R13.2)', async () => {
    await designateHub('read-only')
    const out = value<{ devHub: { username: string; label: string | null }; available: boolean; quota: { canCreate: boolean } | null }>(
      await dispatch(getDevHub, {}, extra(), deps),
    )
    expect(out).toMatchObject({ devHub: { username: SAMPLE_DEV_HUB_USERNAME, label: 'Hub' }, available: true, quota: { canCreate: true } })
  })

  it("returns the quota's Read_Time and reads it again with refreshQuota (org-metadata-cache R10.1, R10.2)", async () => {
    await designateHub('read-only')
    type Out = { readAt: string | null; stale: boolean; quota: { readAt: string } | null }
    const first = await dispatch(getDevHub, {}, extra(), deps)
    const out = value<Out>(first)
    expect(out.readAt).not.toBeNull()
    expect(out).toMatchObject({ stale: false, readAt: out.quota?.readAt })
    expect(first.content[0].text).toContain(`Quota read at ${out.readAt}.`)
    expect(quotaReads).toBe(1)

    // The stored copy is reused, then refreshQuota reads the Dev Hub again.
    expect(value<Out>(await dispatch(getDevHub, {}, extra(), deps)).readAt).toBe(out.readAt)
    expect(quotaReads).toBe(1)
    await dispatch(getDevHub, { refreshQuota: true }, extra(), deps)
    expect(quotaReads).toBe(2)
  })
})

describe('list_scratch_orgs', () => {
  it('returns the scratch org list Read_Time and reads it again with refresh (org-metadata-cache R10.1, R10.2)', async () => {
    await designateHub('read-only')
    type Out = { readAt: string | null; stale: boolean }
    const first = await dispatch(listScratchOrgs, {}, extra(), deps)
    const out = value<Out>(first)
    expect(out.readAt).not.toBeNull()
    expect(out.stale).toBe(false)
    expect(first.content[0].text).toContain(`Scratch org list read at ${out.readAt}.`)
    expect(scratchListReads).toBe(1)

    await dispatch(listScratchOrgs, {}, extra(), deps)
    expect(scratchListReads).toBe(1)
    await dispatch(listScratchOrgs, { refresh: true }, extra(), deps)
    expect(scratchListReads).toBe(2)
  })
})

describe('create_scratch_org', () => {
  it('requires an idempotencyKey', async () => {
    await designateHub()
    expect(errorCode(await dispatch(createScratchOrg, { alias: 'feature' }, extra(), deps))).toBe('invalid_input')
    expect(gateway.creates).toEqual([])
  })

  it('starts one creation as the agent, replays it for a repeated key, and audits each call (R13.8, R13.10)', async () => {
    await designateHub()
    type Out = { operation: { id: string; kind: string; startedBy: string; final: boolean } }
    const first = value<Out>(await dispatch(createScratchOrg, { alias: 'feature', idempotencyKey: 'create-1' }, extra(), deps))
    expect(first.operation).toMatchObject({ kind: 'scratch_create', startedBy: 'agent' })
    const again = value<Out>(await dispatch(createScratchOrg, { alias: 'feature', idempotencyKey: 'create-1' }, extra(), deps))
    expect(again.operation.id).toBe(first.operation.id)
    expect(gateway.creates).toHaveLength(1)
    expect((await storage.orgOperations.list('sample')).filter((op) => op.kind === 'scratch_create')).toHaveLength(1)

    const read = value<Out>(await dispatch(getOrgOperation, { operationId: first.operation.id }, extra(), deps))
    expect(read.operation.id).toBe(first.operation.id)

    const { items } = await storage.agentAudit.list({ limit: 10 })
    expect(items.filter((entry) => entry.toolName === 'create_scratch_org')).toHaveLength(2)
  })
})

describe('get_org_operation', () => {
  it('answers an unknown id as not_found', async () => {
    await designateHub('read-only')
    expect(errorCode(await dispatch(getOrgOperation, { operationId: 'op_nope' }, extra(), deps))).toBe('not_found')
  })
})
