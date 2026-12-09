// HTTP sessions and the `/mcp` handler (R2.1 to R2.3, R3.5, R3.6, R20.4),
// exercised with Web Request objects and a real SDK client whose fetch calls
// the handler directly.
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resetConfigForTests } from '@/lib/config'
import { MemoryStorage } from '@/lib/storage/memory'
import { createMcpServer } from '../server'
import type { McpServices } from '../services'
import { createChangeDetector } from '../subscriptions'
import { createMcpRouteHandler } from './handler'
import {
  createHttpSessions,
  EVENT_STREAM_CACHE_CONTROL,
  HTTP_WATCH_MS,
  type HttpSessions,
  MAX_HTTP_SESSIONS,
  SESSION_IDLE_MS,
} from './sessions'
import { createTokenService } from './token'

const PORT = 3000
const HOST = `127.0.0.1:${PORT}`
const URL_MCP = `http://${HOST}/mcp`

type FakeTimer = { fn: () => void; ms: number; active: boolean }

let storage: MemoryStorage
let clock: number
let watchTimers: FakeTimer[]
let sessions: HttpSessions
let handler: (request: Request) => Promise<Response>
let token: string
let clients: Client[]
let nextId: number
const savedSource = process.env.OPENDEPLOY_ORG_SOURCE

beforeEach(async () => {
  process.env.OPENDEPLOY_ORG_SOURCE = 'sample'
  resetConfigForTests()
  storage = new MemoryStorage()
  await storage.agentSettings.set({ enabled: true, httpEnabled: true })
  token = (await createTokenService({ storage }).rotate()).token
  clock = Date.parse('2026-05-01T10:00:00.000Z')
  watchTimers = []
  clients = []
  nextId = 0
  const services = { storage, clock: { now: () => new Date(clock) }, pipelines: null } as unknown as McpServices
  sessions = createHttpSessions({
    storage: () => storage,
    now: () => clock,
    generateId: () => `session-${++nextId}`,
    timers: {
      setInterval: (fn, ms) => {
        const timer = { fn, ms, active: true }
        watchTimers.push(timer)
        return timer
      },
      clearInterval: (handle) => {
        ;(handle as FakeTimer).active = false
      },
    },
    createServer: (sessionId) =>
      createMcpServer({
        transport: 'http',
        sessionId,
        storage: () => storage,
        services: () => services,
        mode: () => 'sample',
        now: () => clock,
        timers: { setInterval: () => null, clearInterval: () => {} },
        ownerId: 'owner-1',
        detector: createChangeDetector({ storage: () => storage, timers: { setInterval: () => null, clearInterval: () => {} } }),
        stderr: () => {},
      }),
    stderr: () => {},
  })
  handler = createMcpRouteHandler({ storage: () => storage, port: () => PORT, sessions: () => sessions, stderr: () => {} })
})

afterEach(async () => {
  for (const client of clients) await client.close().catch(() => undefined)
  await sessions.closeAll('test end')
  sessions.stop()
  if (savedSource === undefined) delete process.env.OPENDEPLOY_ORG_SOURCE
  else process.env.OPENDEPLOY_ORG_SOURCE = savedSource
  resetConfigForTests()
})

const initializeBody = (id = 1) =>
  JSON.stringify({
    jsonrpc: '2.0',
    id,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'raw-client', version: '1.0.0' } },
  })

function mcpRequest(
  init: { method?: string; body?: BodyInit | null; headers?: Record<string, string>; auth?: boolean } = {},
): Request {
  const headers: Record<string, string> = {
    host: HOST,
    accept: 'application/json, text/event-stream',
    'content-type': 'application/json',
    ...(init.auth === false ? {} : { authorization: `Bearer ${token}` }),
    ...init.headers,
  }
  const method = init.method ?? 'POST'
  const body = method === 'POST' ? (init.body ?? initializeBody()) : null
  return new Request(URL_MCP, { method, headers, body, ...(body instanceof ReadableStream ? { duplex: 'half' } : {}) } as RequestInit)
}

/** A real SDK client whose fetch calls the handler with the Host header a local client sends. */
async function connectClient(name = 'test-client'): Promise<{ client: Client; transport: StreamableHTTPClientTransport }> {
  const transport = new StreamableHTTPClientTransport(new URL(URL_MCP), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
    fetch: async (url, init) => {
      const headers = new Headers(init?.headers)
      headers.set('host', HOST)
      return handler(new Request(url, { ...init, headers }))
    },
  })
  const client = new Client({ name, version: '1.0.0' })
  clients.push(client)
  await client.connect(transport)
  return { client, transport }
}

describe('route guard', () => {
  it('rejects a missing token with 401 before the body is read', async () => {
    let pulled = false
    // highWaterMark 0: the stream is pulled only when someone reads the body.
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulled = true
          controller.enqueue(new TextEncoder().encode(initializeBody()))
          controller.close()
        },
      },
      { highWaterMark: 0 },
    )
    const request = mcpRequest({ body, auth: false })
    const response = await handler(request)
    expect(response.status).toBe(401)
    expect(response.headers.get('www-authenticate')).toBe('Bearer')
    expect(await response.text()).toBe('')
    expect(pulled).toBe(false)
    expect(request.bodyUsed).toBe(false)
    expect(sessions.size).toBe(0)
  })

  it('answers 404 while the HTTP_Transport is off, even with a valid token', async () => {
    await storage.agentSettings.set({ httpEnabled: false })
    const response = await handler(mcpRequest())
    expect(response.status).toBe(404)
    expect(sessions.size).toBe(0)
  })
})

describe('sessions', () => {
  it('creates a session on initialize and returns Mcp-Session-Id on an event stream', async () => {
    const response = await handler(mcpRequest())
    expect(response.status).toBe(200)
    expect(response.headers.get('mcp-session-id')).toBe('session-1')
    expect(response.headers.get('content-type')).toContain('text/event-stream')
    expect(response.headers.get('cache-control')).toBe(EVENT_STREAM_CACHE_CONTROL)
    await response.body?.cancel()
    expect(sessions.size).toBe(1)
  })

  it('serves a real SDK client over the session', async () => {
    const { client, transport } = await connectClient()
    expect(transport.sessionId).toBe('session-1')
    const { tools } = await client.listTools()
    expect(tools.length).toBeGreaterThan(0)
    expect(sessions.size).toBe(1)
  })

  it(`refuses the ${MAX_HTTP_SESSIONS + 1}th initialize with 429, Retry-After, and rate_limited`, async () => {
    for (let i = 0; i < MAX_HTTP_SESSIONS; i++) {
      const response = await handler(mcpRequest())
      expect(response.status).toBe(200)
      await response.body?.cancel()
    }
    expect(sessions.size).toBe(MAX_HTTP_SESSIONS)

    const refused = await handler(mcpRequest())
    expect(refused.status).toBe(429)
    const retryAfter = Number(refused.headers.get('retry-after'))
    expect(retryAfter).toBeGreaterThanOrEqual(1)
    const body = (await refused.json()) as { errorCode: string; details: { retryAfterSeconds: number; limit: string } }
    expect(body.errorCode).toBe('rate_limited')
    expect(body.details).toMatchObject({ retryAfterSeconds: retryAfter, limit: 'http_sessions' })
    expect(sessions.size).toBe(MAX_HTTP_SESSIONS)
  })

  it('answers 404 to an unknown session id', async () => {
    const response = await handler(mcpRequest({ method: 'GET', headers: { 'mcp-session-id': 'no-such-session' } }))
    expect(response.status).toBe(404)
  })

  it('removes the session on DELETE', async () => {
    const { transport } = await connectClient()
    expect(sessions.size).toBe(1)
    await transport.terminateSession()
    expect(sessions.size).toBe(0)
    const after = await handler(mcpRequest({ method: 'GET', headers: { 'mcp-session-id': 'session-1' } }))
    expect(after.status).toBe(404)
  })

  it('closes a session after 30 minutes without a request', async () => {
    await connectClient()
    // Let the client's standalone GET stream open before the clock moves.
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(sessions.size).toBe(1)
    clock += SESSION_IDLE_MS - 1
    await sessions.tick()
    expect(sessions.size).toBe(1)
    clock += 1
    await sessions.tick()
    expect(sessions.size).toBe(0)
  })

  it('starts a 2 s watcher on first use that closes every session when http_enabled turns off', async () => {
    await connectClient('a')
    await connectClient('b')
    expect(sessions.size).toBe(2)
    const active = watchTimers.filter((t) => t.active)
    expect(active).toHaveLength(1)
    expect(active[0].ms).toBe(HTTP_WATCH_MS)

    await sessions.tick()
    expect(sessions.size).toBe(2)

    await storage.agentSettings.set({ httpEnabled: false })
    active[0].fn()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(sessions.size).toBe(0)
  })
})
