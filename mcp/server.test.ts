// createMcpServer through a real SDK Client over the in-memory transport
// (R1.7, R1.8, R1.9, R24.6, R26.5): the advertised catalog, a call reaching
// dispatch, the instructions, the agent_sessions row, the protocol floor, and
// the resources and prompts.
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { type JSONRPCMessage, McpError } from '@modelcontextprotocol/sdk/types.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resetConfigForTests } from '@/lib/config'
import { MemoryStorage } from '@/lib/storage/memory'
import type { OrgSourceMode } from '@/lib/storage/types'
import { PROMPT_NAMES } from './prompts'
import { RESOURCE_TEMPLATES } from './resources'
import { inputJsonSchema, outputJsonSchema } from './schema'
import {
  buildServerInstructions,
  createMcpServer,
  type McpServerHandle,
  SAMPLE_INSTRUCTIONS_PREFIX,
  SESSION_HEARTBEAT_MS,
  type SessionTimers,
} from './server'
import type { McpServices } from './services'
import { createChangeDetector } from './subscriptions'
import { TOOL_CATALOG } from './tools/index'

type FakeTimer = { fn: () => void; ms: number; active: boolean }

let storage: MemoryStorage
let clock: number
let timers: FakeTimer[]
let fakeTimers: SessionTimers
let handles: McpServerHandle[]
let clients: Client[]

const savedSource = process.env.OPENDEPLOY_ORG_SOURCE

beforeEach(async () => {
  process.env.OPENDEPLOY_ORG_SOURCE = 'sample'
  resetConfigForTests()
  storage = new MemoryStorage()
  await storage.agentSettings.set({ enabled: true })
  clock = Date.parse('2026-05-01T10:00:00.000Z')
  timers = []
  fakeTimers = {
    setInterval: (fn, ms) => {
      const timer = { fn, ms, active: true }
      timers.push(timer)
      return timer
    },
    clearInterval: (handle) => {
      ;(handle as FakeTimer).active = false
    },
  }
  handles = []
  clients = []
})

afterEach(async () => {
  for (const client of clients) await client.close().catch(() => undefined)
  for (const handle of handles) await handle.close().catch(() => undefined)
  if (savedSource === undefined) delete process.env.OPENDEPLOY_ORG_SOURCE
  else process.env.OPENDEPLOY_ORG_SOURCE = savedSource
  resetConfigForTests()
})

function build(options: { mode?: OrgSourceMode; refused?: string[]; sessionId?: string } = {}): McpServerHandle {
  const mode = options.mode ?? 'sample'
  const services = { storage, clock: { now: () => new Date(clock) }, pipelines: null } as unknown as McpServices
  const handle = createMcpServer({
    transport: 'stdio',
    sessionId: options.sessionId ?? 'session-1',
    storage: () => storage,
    services: () => services,
    mode: () => mode,
    now: () => clock,
    timers: fakeTimers,
    ownerId: 'owner-1',
    detector: createChangeDetector({ storage: () => storage, timers: { setInterval: () => null, clearInterval: () => {} } }),
    onProtocolRefused: (v) => options.refused?.push(v),
    stderr: () => {},
  })
  handles.push(handle)
  return handle
}

async function connectClient(handle: McpServerHandle): Promise<Client> {
  const client = new Client({ name: 'test-client', version: '1.2.3' })
  clients.push(client)
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await Promise.all([handle.connect(serverSide), client.connect(clientSide)])
  return client
}

/** Lets queued in-memory messages and storage writes settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 10))

describe('tools', () => {
  it('advertises every catalog tool with its name, title, description, schemas, and annotations', async () => {
    const client = await connectClient(build())
    const { tools } = await client.listTools()
    expect(tools.map((t) => t.name)).toEqual(TOOL_CATALOG.map((t) => t.name))
    for (const tool of TOOL_CATALOG) {
      const listed = tools.find((t) => t.name === tool.name)!
      expect(listed.title).toBe(tool.title)
      expect(listed.description).toBe(tool.description)
      expect(listed.annotations).toEqual(tool.annotations)
      expect(listed.inputSchema).toEqual(inputJsonSchema(tool.input))
      expect(listed.outputSchema).toEqual(outputJsonSchema(tool.output))
    }
  })

  it('runs tools/call through dispatch, which audits the call with the Client_Identity', async () => {
    const client = await connectClient(build())
    const result = await client.callTool({ name: 'get_workflow_guide', arguments: {} })
    expect(result.isError).toBeUndefined()
    expect(typeof (result.structuredContent as { guide?: unknown }).guide).toBe('string')

    const entries = (await storage.agentAudit.list({ limit: 10 })).items
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ toolName: 'get_workflow_guide', clientName: 'test-client', clientVersion: '1.2.3', sessionId: 'session-1', transport: 'stdio', outcome: 'ok' })
  })

  it('returns a typed error result from dispatch for invalid input', async () => {
    const client = await connectClient(build())
    const result = await client.callTool({ name: 'get_workflow_guide', arguments: { stray: 1 } })
    expect(result.isError).toBe(true)
    expect((result.structuredContent as { errorCode: string }).errorCode).toBe('invalid_input')
  })

  it('keeps an unknown tool name a protocol error', async () => {
    const client = await connectClient(build())
    await expect(client.callTool({ name: 'no_such_tool', arguments: {} })).rejects.toBeInstanceOf(McpError)
  })
})

describe('instructions', () => {
  it('states sample mode first and points to get_workflow_guide', async () => {
    const client = await connectClient(build({ mode: 'sample' }))
    const text = client.getInstructions()!
    expect(text.startsWith(SAMPLE_INSTRUCTIONS_PREFIX)).toBe(true)
    expect(text).toContain('Org_Data_Source is sample')
    expect(text).toContain('get_workflow_guide')
  })

  it('states the cli Org_Data_Source without the sample prefix', async () => {
    const client = await connectClient(build({ mode: 'cli' }))
    const text = client.getInstructions()!
    expect(text).toBe(buildServerInstructions('cli'))
    expect(text).not.toContain(SAMPLE_INSTRUCTIONS_PREFIX)
    expect(text).toContain('Org_Data_Source is cli')
    expect(text).toContain('get_workflow_guide')
  })
})

describe('agent_sessions', () => {
  it('writes the row at initialize, heartbeats it every 10 s, and removes it on close', async () => {
    const handle = build()
    const client = await connectClient(handle)
    await settle()

    expect(handle.session.client).toEqual({ name: 'test-client', version: '1.2.3' })
    const started = clock
    let rows = await storage.agentSessions.listLive(clock, 30_000)
    expect(rows).toEqual([
      {
        sessionId: 'session-1',
        transport: 'stdio',
        clientName: 'test-client',
        clientVersion: '1.2.3',
        ownerId: 'owner-1',
        startedAt: new Date(started).toISOString(),
        heartbeatAt: started,
      },
    ])

    const heartbeat = timers.find((t) => t.active)!
    expect(heartbeat.ms).toBe(SESSION_HEARTBEAT_MS)
    clock += SESSION_HEARTBEAT_MS
    heartbeat.fn()
    await settle()
    rows = await storage.agentSessions.listLive(clock, 30_000)
    expect(rows[0].heartbeatAt).toBe(clock)

    await client.close()
    await settle()
    expect(heartbeat.active).toBe(false)
    expect(await storage.agentSessions.listLive(clock, 30_000)).toEqual([])
  })
})

describe('protocol floor', () => {
  async function initializeRaw(handle: McpServerHandle, protocolVersion: string) {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    const replies: JSONRPCMessage[] = []
    let closed = false
    clientSide.onmessage = (m) => replies.push(m)
    clientSide.onclose = () => {
      closed = true
    }
    await handle.connect(serverSide)
    await clientSide.start()
    await clientSide.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion, capabilities: {}, clientInfo: { name: 'old-client', version: '0.1' } },
    })
    await clientSide.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    await settle()
    return { replies, closed: () => closed }
  }

  it('closes the transport and reports the revision when the client asks for 2025-03-26', async () => {
    const refused: string[] = []
    const handle = build({ refused })
    const { closed } = await initializeRaw(handle, '2025-03-26')
    expect(handle.requestedProtocolVersion()).toBe('2025-03-26')
    expect(refused).toEqual(['2025-03-26'])
    expect(closed()).toBe(true)
    expect(await storage.agentSessions.listLive(clock, 30_000)).toEqual([])
  })

  it('keeps a 2025-06-18 session open', async () => {
    const refused: string[] = []
    const handle = build({ refused })
    const { replies, closed } = await initializeRaw(handle, '2025-06-18')
    const reply = replies.find((m) => 'id' in m && m.id === 1) as unknown as { result: { protocolVersion: string } }
    expect(reply.result.protocolVersion).toBe('2025-06-18')
    expect(refused).toEqual([])
    expect(closed()).toBe(false)
    expect(await storage.agentSessions.listLive(clock, 30_000)).toHaveLength(1)
  })
})

describe('resources and prompts', () => {
  it('lists the four prompts, the seven resource templates, and declares subscribe and logging', async () => {
    const client = await connectClient(build())
    expect(client.getServerCapabilities()).toMatchObject({
      tools: {},
      resources: { subscribe: true, listChanged: false },
      prompts: { listChanged: false },
      logging: {},
    })
    const { prompts } = await client.listPrompts()
    expect(prompts.map((p) => p.name).sort()).toEqual([...PROMPT_NAMES].sort())
    const { resourceTemplates } = await client.listResourceTemplates()
    expect(resourceTemplates.map((t) => t.uriTemplate).sort()).toEqual(RESOURCE_TEMPLATES.map((t) => t.uriTemplate).sort())
    const { resources } = await client.listResources()
    expect(resources).toEqual([])
  })
})
