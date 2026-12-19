import { beforeEach, describe, expect, it } from 'vitest'
import type { FinderListing } from '@/lib/changes/finder'
import { createOrgRegistry } from '@/lib/environments/registry'
import type { OrgChange } from '@/lib/salesforce/gateway'
import { createMemoryCancellationStore, SampleOrgGateway } from '@/lib/salesforce/sample-gateway'
import { MemoryStorage } from '@/lib/storage/memory'
import type { OrgType } from '@/lib/storage/types'
import type { AgentAccessLevel } from '../access/levels'
import { type DispatchDeps, type DispatchExtra, dispatch, type ToolCallResult } from '../pipeline'
import { createSessionLimiter } from '../rate-limit'
import { inputJsonSchema, outputJsonSchema } from '../schema'
import type { ChangeFinder, McpServices } from '../services'
import { ANNOTATION_KEYS, type ElicitationPort } from '../tool'
import { listChanges, listEnvironments } from './environments'
import { TOOL_CATALOG } from './index'

const START = Date.parse('2026-03-01T12:00:00Z')
const noElicit: ElicitationPort = { supported: false, request: () => Promise.reject(new Error('no elicitation')) }

type ListEnvironmentsOut = { environments: Array<Record<string, unknown>> }
type ListChangesOut = {
  environment: string
  fetchedAt: string
  cached: boolean
  items: Array<{ id: string; kind: string; selectable: boolean; modifiedBy: string | null; fullName: string; type: string }>
  nextCursor: string | null
  total?: number
}

let storage: MemoryStorage
let clock: number
let extra: DispatchExtra
let deps: DispatchDeps
let listings: Map<string, OrgChange[]>
let finderCalls: { envId: string; refresh: boolean }[]
let services: McpServices
let orgListReads: number

/** The sample org gateway, counting `sf org list` reads. */
class CountingOrgGateway extends SampleOrgGateway {
  override async listOrgs() {
    orgListReads += 1
    return super.listOrgs()
  }
}

function change(type: string, name: string, modifiedBy: string, kind: OrgChange['kind'] = 'changed'): OrgChange {
  return {
    id: `${type}:${name}`,
    type,
    name,
    modifiedBy,
    lastModified: '2026-02-28T10:00:00.000Z',
    kind,
    namespace: null,
    displayName: name,
    installed: false,
  }
}

/** A Change_Finder with the real 60-second cache rule, over fixed listings keyed by Environment id. */
function fakeFinder(): ChangeFinder {
  const cache = new Map<string, FinderListing & { at: number }>()
  return {
    listChanges: async (envId, options = {}) => {
      finderCalls.push({ envId, refresh: options.refresh === true })
      const hit = cache.get(envId)
      if (!options.refresh && hit && clock - hit.at < 60_000) return hit
      const listing = { tracking: true, changes: [...(listings.get(envId) ?? [])], fetchedAt: new Date(clock).toISOString(), windowDays: 7, at: clock }
      cache.set(envId, listing)
      return listing
    },
    resolveSelection: async () => {
      throw new Error('not used')
    },
  }
}

async function addEnv(label: string, username: string, orgType: OrgType, level: AgentAccessLevel | null): Promise<string> {
  const env = await storage.environments.create({ username, alias: null, label, orgType, instanceUrl: null, mode: 'sample' })
  if (level) await storage.accessLevels.set('environment', env.id, level)
  return env.id
}

function value<T>(result: ToolCallResult): T {
  expect(result.isError, JSON.stringify(result.structuredContent)).toBeUndefined()
  return result.structuredContent as T
}

function errorOf(result: ToolCallResult) {
  expect(result.isError).toBe(true)
  return result.structuredContent as { errorCode: string; message: string; nextAction: string; details?: Record<string, unknown> }
}

let devId: string

beforeEach(async () => {
  storage = new MemoryStorage()
  await storage.agentSettings.set({ enabled: true })
  clock = START
  finderCalls = []
  listings = new Map()

  devId = await addEnv('Dev', 'sample-dev@opendeploy.sample', 'sandbox', 'full-with-approval')
  await addEnv('QA', 'sample-qa@opendeploy.sample', 'sandbox', 'read-only')
  await addEnv('Hidden', 'sample-uat@opendeploy.sample', 'sandbox', 'off')
  await addEnv('Prod', 'sample-prod@opendeploy.sample', 'production', 'non-production')
  // Saved, but no longer authorized in the CLI.
  await addEnv('Gone', 'gone@example.com', 'sandbox', 'read-only')

  orgListReads = 0
  const orgGateway = new CountingOrgGateway({ now: () => clock, cancellations: createMemoryCancellationStore() })
  const registry = createOrgRegistry({
    storage: () => storage,
    gateway: async () => orgGateway,
    mode: () => 'sample',
    now: () => clock,
  })
  services = { storage, registry, finder: fakeFinder() } as unknown as McpServices

  extra = {
    session: {
      id: 'session-1',
      transport: 'stdio',
      client: { name: 'test-client', version: '1.0.0' },
      capabilities: undefined,
      limiter: createSessionLimiter({ now: () => clock }),
      elicit: noElicit,
    },
  }
  deps = {
    storage: () => storage,
    mode: () => 'sample',
    now: () => clock,
    services: () => services,
    serviceAvailable: () => true,
    settingsAddress: () => 'http://127.0.0.1:3000/settings/agent',
    outputCheck: 'throw',
    stderr: () => {},
  }
})

describe('catalog', () => {
  it('registers the environment tools with the annotations from the catalog table', () => {
    const byName = new Map(TOOL_CATALOG.map((tool) => [tool.name, tool]))
    expect(byName.get('list_environments')?.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false })
    expect(byName.get('list_changes')?.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true })
    for (const tool of [listEnvironments, listChanges]) {
      expect(tool.category).toBe('read')
      expect(tool.needs).toEqual([])
      for (const key of ANNOTATION_KEYS) expect(typeof tool.annotations[key]).toBe('boolean')
      expect(tool.description).toMatch(/Changes nothing/)
      expect(tool.description).toMatch(/Cannot start an Approval_Request/)
      expect(() => inputJsonSchema(tool.input)).not.toThrow()
      expect(() => outputJsonSchema(tool.output)).not.toThrow()
    }
  })

  it('has unique tool names', () => {
    const names = TOOL_CATALOG.map((tool) => tool.name)
    expect(new Set(names).size).toBe(names.length)
  })
})

describe('list_environments', () => {
  it('lists accessible Environments in pipeline order with level, availability, and position, and drops `off`', async () => {
    const out = value<ListEnvironmentsOut>(await dispatch(listEnvironments, {}, extra, deps))
    expect(out.environments).toEqual([
      { label: 'Dev', orgType: 'sandbox', available: true, unavailableReason: null, loginCommand: null, position: 1, level: 'full-with-approval' },
      { label: 'QA', orgType: 'sandbox', available: true, unavailableReason: null, loginCommand: null, position: 2, level: 'read-only' },
      { label: 'Prod', orgType: 'production', available: true, unavailableReason: null, loginCommand: null, position: 3, level: 'non-production' },
      {
        label: 'Gone',
        orgType: 'sandbox',
        available: false,
        unavailableReason: 'not_authorized',
        loginCommand: 'sf org login web --alias gone@example.com --instance-url https://test.salesforce.com',
        position: 4,
        level: 'read-only',
      },
    ])
  })

  it('reads levels on every call, so a change applies on the next call', async () => {
    await storage.accessLevels.set('environment', devId, 'off')
    const out = value<ListEnvironmentsOut>(await dispatch(listEnvironments, {}, extra, deps))
    expect(out.environments.map((env) => env.label)).toEqual(['QA', 'Prod', 'Gone'])
    expect(out.environments[0].position).toBe(1)
  })

  it('treats an Environment without a stored level as `off`', async () => {
    await addEnv('NoLevel', 'nolevel@example.com', 'sandbox', null)
    const out = value<ListEnvironmentsOut>(await dispatch(listEnvironments, {}, extra, deps))
    expect(out.environments.map((env) => env.label)).not.toContain('NoLevel')
  })

  it('returns the Org_List Read_Time, reuses the stored copy, and reads again on refresh (org-metadata-cache R10.1, R10.2)', async () => {
    type Out = ListEnvironmentsOut & { readAt: string; stale: boolean }
    const first = value<Out>(await dispatch(listEnvironments, {}, extra, deps))
    expect(first).toMatchObject({ readAt: new Date(START).toISOString(), stale: false })
    expect(orgListReads).toBe(1)

    clock += 60_000
    const stored = await dispatch(listEnvironments, {}, extra, deps)
    expect(value<Out>(stored)).toMatchObject({ readAt: new Date(START).toISOString(), stale: false })
    expect(stored.content[0].text).toContain(`Org list read at ${new Date(START).toISOString()}.`)
    expect(orgListReads).toBe(1)

    const refreshed = value<Out>(await dispatch(listEnvironments, { refresh: true }, extra, deps))
    expect(refreshed).toMatchObject({ readAt: new Date(clock).toISOString(), stale: false })
    expect(orgListReads).toBe(2)

    // Past the 5 minute Freshness_Limit: the stored copy comes back marked stale.
    const refreshedAt = clock
    clock += 6 * 60_000
    const old = await dispatch(listEnvironments, {}, extra, deps)
    expect(value<Out>(old)).toMatchObject({ readAt: new Date(refreshedAt).toISOString(), stale: true })
    expect(old.content[0].text).toContain('pass refresh true')
  })

  it('names the unavailable Environment and its login command in the summary', async () => {
    const result = await dispatch(listEnvironments, {}, extra, deps)
    expect(result.content[0].text).toContain('1 unavailable')
    expect(result.content[0].text).toContain('sf org login web --alias gone@example.com')
  })
})

describe('list_changes', () => {
  beforeEach(() => {
    listings.set(devId, [
      change('ApexClass', 'InvoiceService', 'Ada Lovelace'),
      change('ApexClass', 'InvoiceServiceTest', 'Grace Hopper'),
      change('CustomObject', 'Invoice__c', 'Ada Lovelace'),
      change('ApexTrigger', 'InvoiceTrigger', 'Ada Lovelace', 'deleted'),
      change('Flow', 'Approve_Invoice', 'Grace Hopper'),
    ])
  })

  it('lists every Change sorted by id, with deleted Changes shown as not selectable', async () => {
    const out = value<ListChangesOut>(await dispatch(listChanges, { environment: 'Dev' }, extra, deps))
    expect(out.environment).toBe('Dev')
    expect(out.items.map((item) => item.id)).toEqual([
      'ApexClass:InvoiceService',
      'ApexClass:InvoiceServiceTest',
      'ApexTrigger:InvoiceTrigger',
      'CustomObject:Invoice__c',
      'Flow:Approve_Invoice',
    ])
    expect(out.items.find((item) => item.id === 'ApexTrigger:InvoiceTrigger')).toMatchObject({ kind: 'deleted', selectable: false })
    expect(out.items.filter((item) => item.selectable)).toHaveLength(4)
    expect(out.total).toBe(5)
    expect(out.nextCursor).toBeNull()
    expect(out.fetchedAt).toBe(new Date(START).toISOString())
    expect(out.cached).toBe(false)
  })

  it('applies the name, type, and modifier filters case-insensitively', async () => {
    const byType = value<ListChangesOut>(await dispatch(listChanges, { environment: 'Dev', type: 'apexclass' }, extra, deps))
    expect(byType.items.map((item) => item.fullName)).toEqual(['InvoiceService', 'InvoiceServiceTest'])

    const byName = value<ListChangesOut>(await dispatch(listChanges, { environment: 'Dev', name: 'TEST' }, extra, deps))
    expect(byName.items.map((item) => item.fullName)).toEqual(['InvoiceServiceTest'])

    const byModifier = value<ListChangesOut>(
      await dispatch(listChanges, { environment: 'Dev', modifier: 'grace', type: 'Flow' }, extra, deps),
    )
    expect(byModifier.items.map((item) => item.id)).toEqual(['Flow:Approve_Invoice'])
  })

  it('reuses the cached listing unless refresh is set', async () => {
    await dispatch(listChanges, { environment: 'Dev' }, extra, deps)
    clock += 10_000
    const second = value<ListChangesOut>(await dispatch(listChanges, { environment: 'Dev' }, extra, deps))
    expect(second.cached).toBe(true)
    expect(second.fetchedAt).toBe(new Date(START).toISOString())

    const refreshed = value<ListChangesOut>(await dispatch(listChanges, { environment: 'Dev', refresh: true }, extra, deps))
    expect(refreshed.cached).toBe(false)
    expect(refreshed.fetchedAt).toBe(new Date(clock).toISOString())
    expect(finderCalls.map((call) => call.refresh)).toEqual([false, false, true])
  })

  it("returns the listing's Read_Time and stale flag from the Change_Finder (org-metadata-cache R10.1)", async () => {
    type Out = ListChangesOut & { readAt: string; stale: boolean }
    const fresh = value<Out>(await dispatch(listChanges, { environment: 'Dev' }, extra, deps))
    expect(fresh).toMatchObject({ readAt: new Date(START).toISOString(), stale: false })

    const readAt = '2026-03-01T11:50:00.000Z'
    services.finder = {
      ...services.finder,
      listChanges: async () => ({
        tracking: true,
        changes: [],
        fetchedAt: readAt,
        windowDays: 7,
        detail: { readAt, stale: true, refreshing: true },
      }),
    }
    const result = await dispatch(listChanges, { environment: 'Dev' }, extra, deps)
    expect(value<Out>(result)).toMatchObject({ readAt, stale: true, cached: true })
    expect(result.content[0].text).toContain('pass refresh true to read it again')
  })

  it('pages through the listing with nextCursor without gaps or repeats', async () => {
    const seen: string[] = []
    let cursor: string | undefined
    for (let page = 0; page < 5; page += 1) {
      const out = value<ListChangesOut>(await dispatch(listChanges, { environment: 'Dev', limit: 2, ...(cursor ? { cursor } : {}) }, extra, deps))
      seen.push(...out.items.map((item) => item.id))
      if (!out.nextCursor) break
      cursor = out.nextCursor
    }
    expect(seen).toHaveLength(5)
    expect(new Set(seen).size).toBe(5)
    expect(seen).toEqual([...seen].sort())
  })

  it('refuses a cursor from an older listing as stale', async () => {
    const first = value<ListChangesOut>(await dispatch(listChanges, { environment: 'Dev', limit: 2 }, extra, deps))
    expect(first.nextCursor).not.toBeNull()
    clock += 61_000 // the cache has expired, so the next call makes a new listing
    const error = errorOf(await dispatch(listChanges, { environment: 'Dev', limit: 2, cursor: first.nextCursor }, extra, deps))
    expect(error.errorCode).toBe('invalid_input')
    expect(error.details).toMatchObject({ cursor: 'stale' })
    expect(error.nextAction).toContain('list_changes')
  })

  it('refuses a cursor reused with other filters', async () => {
    const first = value<ListChangesOut>(await dispatch(listChanges, { environment: 'Dev', limit: 1 }, extra, deps))
    const error = errorOf(await dispatch(listChanges, { environment: 'Dev', limit: 1, type: 'ApexClass', cursor: first.nextCursor }, extra, deps))
    expect(error.errorCode).toBe('invalid_input')
    expect(error.details).toMatchObject({ cursor: 'mismatch' })
  })

  it('answers an `off` Environment as not_found, listing only visible labels, without querying the org', async () => {
    const error = errorOf(await dispatch(listChanges, { environment: 'Hidden' }, extra, deps))
    expect(error.errorCode).toBe('not_found')
    // Answered exactly as an unknown label: the name echoes the request, and the valid labels leave it out.
    expect(error.details?.validLabels).toEqual(['Dev', 'QA', 'Prod', 'Gone'])
    expect(finderCalls).toHaveLength(0)
  })

  it('answers an unknown label with not_found and the valid labels', async () => {
    const error = errorOf(await dispatch(listChanges, { environment: 'Nope' }, extra, deps))
    expect(error.errorCode).toBe('not_found')
    expect(JSON.stringify(error)).toContain('QA')
  })

  it('allows a read-only Environment and a production source', async () => {
    listings.set((await storage.environments.list()).find((env) => env.label === 'Prod')!.id, [change('ApexClass', 'A', 'x')])
    expect(value<ListChangesOut>(await dispatch(listChanges, { environment: 'QA' }, extra, deps)).items).toEqual([])
    expect(value<ListChangesOut>(await dispatch(listChanges, { environment: 'Prod' }, extra, deps)).items).toHaveLength(1)
  })

  it('refuses a limit above 200 with invalid_input', async () => {
    const error = errorOf(await dispatch(listChanges, { environment: 'Dev', limit: 201 }, extra, deps))
    expect(error.errorCode).toBe('invalid_input')
    expect(error.details).toMatchObject({ fields: ['limit'] })
  })
})
