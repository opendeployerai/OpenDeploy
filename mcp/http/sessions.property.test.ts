// Property 36: The HTTP session count never exceeds 8.
//
// Random interleavings of concurrent `initialize` bursts, DELETEs of known and
// unknown session ids, transport closes, clock advances past the idle limit,
// and `http_enabled` toggles, all through the `/mcp` handler with Web Request
// objects. After every step: the live session count matches a model and never
// exceeds 8, every 429 carries `Retry-After` and the `rate_limited` shape,
// every successful `initialize` returns a fresh `Mcp-Session-Id`, and while
// fewer than 8 are open an `initialize` succeeds.
//
// **Validates: Requirements 20.4**
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resetConfigForTests } from '@/lib/config'
import { MemoryStorage } from '@/lib/storage/memory'
import { createMcpServer, type McpServerHandle } from '../server'
import type { McpServices } from '../services'
import { createChangeDetector } from '../subscriptions'
import { createMcpRouteHandler } from './handler'
import { createHttpSessions, HTTP_SESSION_RETRY_SECONDS, MAX_HTTP_SESSIONS, SESSION_IDLE_MS } from './sessions'
import { createTokenService } from './token'

const PORT = 3000
const HOST = `127.0.0.1:${PORT}`
const URL_MCP = `http://${HOST}/mcp`

const savedSource = process.env.OPENDEPLOY_ORG_SOURCE

beforeEach(() => {
  process.env.OPENDEPLOY_ORG_SOURCE = 'sample'
  resetConfigForTests()
})

afterEach(() => {
  if (savedSource === undefined) delete process.env.OPENDEPLOY_ORG_SOURCE
  else process.env.OPENDEPLOY_ORG_SOURCE = savedSource
  resetConfigForTests()
})

type Step =
  | { kind: 'burst'; n: number }
  | { kind: 'delete'; known: boolean; pick: number }
  | { kind: 'close'; pick: number }
  | { kind: 'advance'; ms: number }
  | { kind: 'toggle'; enabled: boolean }

const stepArb: fc.Arbitrary<Step> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant('burst' as const), n: fc.integer({ min: 1, max: 20 }) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('delete' as const), known: fc.boolean(), pick: fc.nat() }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('close' as const), pick: fc.nat() }) },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant('advance' as const),
      ms: fc.oneof(fc.integer({ min: 0, max: 10 * 60_000 }), fc.integer({ min: SESSION_IDLE_MS, max: 2 * SESSION_IDLE_MS })),
    }),
  },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('toggle' as const), enabled: fc.boolean() }) },
)

type ServerFactory = (sessionId: string, ctx: { storage: MemoryStorage; now: () => number }) => McpServerHandle

/** A bare SDK server: enough for the transport to answer `initialize`. */
const fakeServer: ServerFactory = () => {
  const server = new McpServer({ name: 'fake', version: '1.0.0' })
  return {
    server,
    session: {} as McpServerHandle['session'],
    connect: (transport) => server.connect(transport),
    close: () => server.close(),
    requestedProtocolVersion: () => null,
  }
}

const realServer: ServerFactory = (sessionId, { storage, now }) => {
  const services = { storage, clock: { now: () => new Date(now()) }, pipelines: null } as unknown as McpServices
  return createMcpServer({
    transport: 'http',
    sessionId,
    storage: () => storage,
    services: () => services,
    mode: () => 'sample',
    now,
    timers: { setInterval: () => null, clearInterval: () => {} },
    ownerId: 'owner-1',
    detector: createChangeDetector({ storage: () => storage, timers: { setInterval: () => null, clearInterval: () => {} } }),
    stderr: () => {},
  })
}

const initializeBody = (id: number) =>
  JSON.stringify({
    jsonrpc: '2.0',
    id,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'pbt-client', version: '1.0.0' } },
  })

async function runScenario(steps: Step[], factory: ServerFactory): Promise<void> {
  const storage = new MemoryStorage()
  await storage.agentSettings.set({ enabled: true, httpEnabled: true })
  const token = (await createTokenService({ storage }).rotate()).token
  let clock = Date.parse('2026-05-01T10:00:00.000Z')
  const now = () => clock
  let nextId = 0
  const handles = new Map<string, McpServerHandle>()

  const sessions = createHttpSessions({
    storage: () => storage,
    now,
    generateId: () => `session-${++nextId}`,
    timers: { setInterval: () => null, clearInterval: () => {} },
    createServer: (sessionId) => {
      const handle = factory(sessionId, { storage, now })
      handles.set(sessionId, handle)
      return handle
    },
    stderr: () => {},
  })
  const handler = createMcpRouteHandler({ storage: () => storage, port: () => PORT, sessions: () => sessions, stderr: () => {} })

  const request = (method: string, extra: Record<string, string> = {}, body: string | null = null) =>
    handler(
      new Request(URL_MCP, {
        method,
        headers: {
          host: HOST,
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
          ...extra,
        },
        body,
      }),
    )

  // Model: open session id -> clock at its last request.
  const open = new Map<string, number>()
  const issued = new Set<string>()
  let enabled = true
  let rpcId = 0

  const check = () => {
    expect(sessions.size).toBeLessThanOrEqual(MAX_HTTP_SESSIONS)
    expect(sessions.size).toBe(open.size)
  }

  try {
    for (const step of steps) {
      switch (step.kind) {
        case 'burst': {
          const before = open.size
          const responses = await Promise.all(
            Array.from({ length: step.n }, () => request('POST', {}, initializeBody(++rpcId))),
          )
          let ok = 0
          for (const response of responses) {
            if (!enabled) {
              expect(response.status).toBe(404)
              await response.body?.cancel()
              continue
            }
            if (response.status === 200) {
              ok += 1
              const id = response.headers.get('mcp-session-id')
              expect(id).toBeTruthy()
              expect(issued.has(id as string)).toBe(false)
              issued.add(id as string)
              open.set(id as string, clock)
              await response.body?.cancel()
              continue
            }
            expect(response.status).toBe(429)
            const retryAfter = response.headers.get('retry-after')
            expect(retryAfter).toBe(String(HTTP_SESSION_RETRY_SECONDS))
            const body = (await response.json()) as {
              errorCode: string
              details: { retryAfterSeconds: number; limit: string }
            }
            expect(body.errorCode).toBe('rate_limited')
            expect(body.details).toMatchObject({ retryAfterSeconds: HTTP_SESSION_RETRY_SECONDS, limit: 'http_sessions' })
          }
          if (enabled) {
            // Every free slot is taken, and no more: while fewer than 8 are open, an initialize succeeds.
            expect(ok).toBe(Math.min(step.n, MAX_HTTP_SESSIONS - before))
          }
          break
        }
        case 'delete': {
          const ids = [...open.keys()]
          const known = step.known && ids.length > 0
          const id = known ? ids[step.pick % ids.length] : `unknown-${step.pick}`
          const response = await request('DELETE', { 'mcp-session-id': id })
          await response.body?.cancel()
          if (!enabled) expect(response.status).toBe(404)
          else if (known) {
            expect(response.status).toBe(200)
            open.delete(id)
          } else expect(response.status).toBe(404)
          break
        }
        case 'close': {
          const ids = [...open.keys()]
          if (ids.length === 0) break
          const id = ids[step.pick % ids.length]
          await handles.get(id)?.close()
          open.delete(id)
          break
        }
        case 'advance': {
          clock += step.ms
          await sessions.tick()
          for (const [id, last] of open) if (clock - last >= SESSION_IDLE_MS) open.delete(id)
          break
        }
        case 'toggle': {
          enabled = step.enabled
          await storage.agentSettings.set({ httpEnabled: enabled })
          await sessions.tick()
          if (!enabled) open.clear()
          break
        }
      }
      check()
    }
  } finally {
    await sessions.closeAll('test end')
    sessions.stop()
  }
}

describe('Property 36: The HTTP session count never exceeds 8', () => {
  it('holds with a lightweight server per session', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(stepArb, { minLength: 1, maxLength: 12 }), (steps) => runScenario(steps, fakeServer)),
      { numRuns: 100 },
    )
  }, 120_000)

  it('holds with the real createMcpServer per session', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(stepArb, { minLength: 1, maxLength: 8 }), (steps) => runScenario(steps, realServer)),
      { numRuns: 100 },
    )
  }, 240_000)
})
