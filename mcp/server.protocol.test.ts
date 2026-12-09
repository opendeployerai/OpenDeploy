// Protocol negotiation of createMcpServer over an InMemoryTransport pair
// (R1.7): `initialize` negotiates 2025-11-25 and 2025-06-18, an older
// revision is refused (answered with 2025-11-25, then the transport closes),
// and the fixed tool list is advertised with `listChanged: false`.
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MemoryStorage } from '@/lib/storage/memory'
import { createMcpServer, type McpServerHandle, SUPPORTED_REVISIONS } from './server'
import type { McpServices } from './services'
import { createChangeDetector } from './subscriptions'

type Reply = { id?: number; result?: { protocolVersion?: string; capabilities?: Record<string, unknown> }; error?: { code: number } }

let storage: MemoryStorage
let handles: McpServerHandle[]
let refused: string[]

beforeEach(async () => {
  storage = new MemoryStorage()
  await storage.agentSettings.set({ enabled: true })
  handles = []
  refused = []
})

afterEach(async () => {
  for (const handle of handles) await handle.close().catch(() => undefined)
})

function build(): McpServerHandle {
  const services = { storage, clock: { now: () => new Date() }, pipelines: null } as unknown as McpServices
  const handle = createMcpServer({
    transport: 'stdio',
    storage: () => storage,
    services: () => services,
    mode: () => 'sample',
    timers: { setInterval: () => null, clearInterval: () => {} },
    detector: createChangeDetector({ storage: () => storage, timers: { setInterval: () => null, clearInterval: () => {} } }),
    onProtocolRefused: (version) => refused.push(version),
    stderr: () => {},
  })
  handles.push(handle)
  return handle
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

/**
 * Sends `initialize` and `notifications/initialized`. With `sameWrite` both
 * are delivered in one tick, as one stdio chunk would be, before the server
 * has answered the request.
 */
async function initialize(protocolVersion: string, options: { sameWrite?: boolean } = {}) {
  const handle = build()
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  const events: string[] = []
  const replies: Reply[] = []
  clientSide.onmessage = (message: JSONRPCMessage) => {
    replies.push(message as Reply)
    events.push(`message ${(message as Reply).id ?? 'notification'}`)
  }
  clientSide.onclose = () => events.push('close')
  await handle.connect(serverSide)
  await clientSide.start()
  const init = clientSide.send({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion, capabilities: {}, clientInfo: { name: 'protocol-test', version: '1.0.0' } },
  })
  if (!options.sameWrite) {
    await init
    await settle()
  }
  const initialized = clientSide.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
  await Promise.all([init, initialized])
  await settle()
  const callTool = async () => {
    await clientSide.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_workflow_guide', arguments: {} } })
    await settle()
    return replies.find((r) => r.id === 2)
  }
  return { reply: replies.find((r) => r.id === 1), events, closed: () => events.includes('close'), callTool }
}

describe('initialize negotiation (R1.7)', () => {
  it.each(SUPPORTED_REVISIONS)('negotiates %s and keeps the session open', async (revision) => {
    const { reply, closed, callTool } = await initialize(revision)
    expect(reply?.result?.protocolVersion).toBe(revision)
    expect(closed()).toBe(false)
    expect(refused).toEqual([])
    expect((await callTool())?.result).toBeDefined()
  })

  it.each(['2025-03-26', '2024-11-05'])('refuses %s: answers with 2025-11-25, reports it, and closes', async (old) => {
    const { reply, events } = await initialize(old)
    expect(reply?.result?.protocolVersion).toBe('2025-11-25')
    expect(refused).toEqual([old])
    expect(events).toEqual(['message 1', 'close'])
  })

  it('sends the initialize response before closing when initialized arrives in the same write', async () => {
    const { reply, events } = await initialize('2025-03-26', { sameWrite: true })
    expect(reply?.result?.protocolVersion).toBe('2025-11-25')
    expect(refused).toEqual(['2025-03-26'])
    expect(events).toEqual(['message 1', 'close'])
  })

  it('negotiates normally when initialized arrives in the same write', async () => {
    const { reply, closed } = await initialize('2025-06-18', { sameWrite: true })
    expect(reply?.result?.protocolVersion).toBe('2025-06-18')
    expect(closed()).toBe(false)
  })

  it('advertises fixed tool, resource, and prompt lists', async () => {
    const { reply } = await initialize('2025-11-25')
    expect(reply?.result?.capabilities).toMatchObject({
      tools: { listChanged: false },
      resources: { subscribe: true, listChanged: false },
      prompts: { listChanged: false },
    })
  })
})
