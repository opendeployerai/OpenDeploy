// HTTP_Transport MCP_Sessions for `/mcp` (R2.3, R3.6, R20.4).
//
// One `WebStandardStreamableHTTPServerTransport` and one `createMcpServer`
// per MCP_Session, keyed by the `Mcp-Session-Id` the transport issues:
//
// - `POST` without a session id and with an `initialize` body creates a
//   session, unless 8 are open (or being opened): then 429 with `Retry-After`
//   and the `rate_limited` shape (R20.4, R20.5).
// - A known id is delegated to its transport. An unknown id gets 404, so the
//   client re-initializes.
// - `DELETE` closes the session; `transport.onclose` removes it from the map.
// - A session without a request for 30 min is closed.
// - Event-stream responses carry `Cache-Control: no-cache, no-transform`, so
//   Next's compression does not buffer them.
// - A watcher, started on first use, reads `agent_settings.http_enabled` every
//   2 s and closes every session when it turns off (R3.6, within 5 s). The
//   route also re-reads the setting per request.
//
// The caller (`mcp/http/handler.ts`) runs `checkMcpRequest` first, so nothing
// here reads a body or a session before the Host, Origin, and token checks.
// No header is ever logged (R3.5).
//
// This module must stay free of `lib/api/*` and `next/*` (cli/build.test.ts).
import { randomUUID } from 'node:crypto'
import { readRequestBody, requestBodyTooLargeMessage } from '@modelcontextprotocol/sdk/server/requestBody.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js'
import { getStorage } from '@/lib/storage'
import type { Storage } from '@/lib/storage/types'
import { toToolError } from '../errors'
import { LIMITS } from '../rate-limit'
import { createMcpServer, type McpServerHandle } from '../server'

export const MAX_HTTP_SESSIONS = LIMITS.httpSessions // R20.4
export const SESSION_IDLE_MS = 30 * 60_000
/** How often the watcher reads `http_enabled` and sweeps idle sessions (R3.6: 5 s bound). */
export const HTTP_WATCH_MS = 2_000
/** `Retry-After` of the session-cap refusal. */
export const HTTP_SESSION_RETRY_SECONDS = 30
/** The bound on an `initialize` body read here; the transport's own default. */
export const MAX_INITIALIZE_BODY_BYTES = 4 * 1024 * 1024

export const EVENT_STREAM_CACHE_CONTROL = 'no-cache, no-transform'

export interface HttpSessions {
  /** Handles one request: finds or creates the session, applies limits, delegates to the transport. */
  handle(request: Request): Promise<Response>
  /** R3.6: within 5 s of http_enabled turning off. */
  closeAll(reason: string): Promise<void>
  readonly size: number
  /** One watcher cycle: closes idle sessions, then closes all when http_enabled is off. Exposed for tests. */
  tick(): Promise<void>
  /** Stops the watcher. Open sessions stay open. */
  stop(): void
}

export type HttpSessionTimers = {
  setInterval(fn: () => void, ms: number): unknown
  clearInterval(handle: unknown): void
}

export type HttpSessionsDeps = {
  storage?: () => Pick<Storage, 'agentSettings'>
  /** Epoch milliseconds. */
  now?: () => number
  timers?: HttpSessionTimers
  generateId?: () => string
  /** Builds the McpServer of a new session; defaults to `createMcpServer({ transport: 'http', sessionId })`. */
  createServer?: (sessionId: string) => McpServerHandle
  maxSessions?: number
  idleMs?: number
  stderr?: (line: string) => void
}

type Entry = {
  id: string
  transport: WebStandardStreamableHTTPServerTransport
  handle: McpServerHandle
  lastActivity: number
}

const defaultTimers: HttpSessionTimers = {
  setInterval: (fn, ms) => {
    const handle = setInterval(fn, ms)
    handle.unref?.()
    return handle
  },
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
}

function jsonRpcError(status: number, code: number, message: string): Response {
  return Response.json({ jsonrpc: '2.0', error: { code, message }, id: null }, { status })
}

const sessionNotFound = () => jsonRpcError(404, -32001, 'Session not found')

/** Adds `Cache-Control: no-cache, no-transform` to an event stream. */
export function withEventStreamHeaders(response: Response): Response {
  const type = response.headers.get('content-type') ?? ''
  if (!type.toLowerCase().includes('text/event-stream')) return response
  try {
    response.headers.set('Cache-Control', EVENT_STREAM_CACHE_CONTROL)
    return response
  } catch {
    // Immutable headers: copy the response.
    const headers = new Headers(response.headers)
    headers.set('Cache-Control', EVENT_STREAM_CACHE_CONTROL)
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
  }
}

/** The 429 answer to an `initialize` over the session cap (R20.4, R20.5). */
export function sessionCapResponse(retryAfterSeconds: number = HTTP_SESSION_RETRY_SECONDS): Response {
  const failure = toToolError({ from: 'limit', limit: 'http_sessions', retryAfterSeconds })
  const seconds = typeof failure.details?.retryAfterSeconds === 'number' ? failure.details.retryAfterSeconds : retryAfterSeconds
  return Response.json(failure, { status: 429, headers: { 'Retry-After': String(seconds) } })
}

function isInitializeBody(body: unknown): boolean {
  return Array.isArray(body) ? body.some((message) => isInitializeRequest(message)) : isInitializeRequest(body)
}

export function createHttpSessions(deps: HttpSessionsDeps = {}): HttpSessions {
  const storage = deps.storage ?? getStorage
  const now = deps.now ?? Date.now
  const timers = deps.timers ?? defaultTimers
  const generateId = deps.generateId ?? randomUUID
  const createServer = deps.createServer ?? ((sessionId: string) => createMcpServer({ transport: 'http', sessionId }))
  const maxSessions = deps.maxSessions ?? MAX_HTTP_SESSIONS
  const idleMs = deps.idleMs ?? SESSION_IDLE_MS
  const stderr = deps.stderr ?? ((line: string) => process.stderr.write(`${line}\n`))

  const sessions = new Map<string, Entry>()
  /** Sessions being initialized: counted against the cap so concurrent initializes cannot exceed it. */
  let pending = 0
  let watcher: unknown = null
  let ticking = false

  const log = (line: string) => {
    try {
      stderr(`[opendeploy-mcp] ${line}`)
    } catch {
      // Logging must not throw.
    }
  }

  function ensureWatcher(): void {
    if (watcher !== null) return
    watcher = timers.setInterval(() => {
      void tick()
    }, HTTP_WATCH_MS)
  }

  async function closeEntry(entry: Entry): Promise<void> {
    sessions.delete(entry.id)
    // server.close closes the transport, whose onclose runs the server's cleanup.
    await entry.handle.close().catch(() => entry.transport.close().catch(() => undefined))
  }

  async function closeAll(reason: string): Promise<void> {
    const entries = [...sessions.values()]
    if (entries.length === 0) return
    await Promise.all(entries.map(closeEntry))
    log(`closed ${entries.length} HTTP MCP session(s): ${reason}`)
  }

  async function tick(): Promise<void> {
    if (ticking) return
    ticking = true
    try {
      const at = now()
      const idle = [...sessions.values()].filter((entry) => at - entry.lastActivity >= idleMs)
      if (idle.length > 0) {
        await Promise.all(idle.map(closeEntry))
        log(`closed ${idle.length} idle HTTP MCP session(s)`)
      }
      if (sessions.size === 0) return
      let enabled: boolean
      try {
        enabled = (await storage().agentSettings.get()).httpEnabled
      } catch (error) {
        log(`could not read the HTTP transport setting: ${error instanceof Error ? error.message : String(error)}`)
        return
      }
      if (!enabled) await closeAll('http transport turned off')
    } finally {
      ticking = false
    }
  }

  async function delegate(entry: Entry, request: Request): Promise<Response> {
    entry.lastActivity = now()
    try {
      return withEventStreamHeaders(await entry.transport.handleRequest(request))
    } finally {
      entry.lastActivity = now()
    }
  }

  async function initialize(request: Request): Promise<Response> {
    let body: unknown
    try {
      const read = await readRequestBody(request, MAX_INITIALIZE_BODY_BYTES)
      if (read.tooLarge) return jsonRpcError(413, -32000, requestBodyTooLargeMessage(MAX_INITIALIZE_BODY_BYTES))
      body = JSON.parse(read.text)
    } catch {
      return jsonRpcError(400, -32700, 'Parse error: Invalid JSON')
    }
    if (!isInitializeBody(body)) return jsonRpcError(400, -32000, 'Bad Request: Mcp-Session-Id header is required')

    // Checked and reserved with no await in between (R20.4).
    if (sessions.size + pending >= maxSessions) return sessionCapResponse()
    pending += 1
    let reserved = true
    const release = () => {
      if (!reserved) return
      reserved = false
      pending -= 1
    }

    const sessionId = generateId()
    let entry: Entry | null = null
    let handle: McpServerHandle | null = null
    try {
      handle = createServer(sessionId)
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: () => sessionId,
        onsessioninitialized: (id) => {
          if (entry === null) return
          release()
          entry.lastActivity = now()
          sessions.set(id, entry)
        },
      })
      entry = { id: sessionId, transport, handle, lastActivity: now() }
      // Set before connect: the SDK chains a handler that is already there.
      transport.onclose = () => {
        if (sessions.get(sessionId)?.transport === transport) sessions.delete(sessionId)
      }
      await handle.connect(transport)
      const response = await transport.handleRequest(request, { parsedBody: body })
      return withEventStreamHeaders(response)
    } catch (error) {
      log(`could not open an HTTP MCP session: ${error instanceof Error ? error.message : String(error)}`)
      if (entry !== null) sessions.delete(entry.id)
      await handle?.close().catch(() => undefined)
      return jsonRpcError(500, -32603, 'Internal error')
    } finally {
      // The transport refused the initialize (bad Accept, bad content type, ...): no session was opened.
      if (reserved) {
        release()
        await handle?.close().catch(() => undefined)
      }
    }
  }

  return {
    async handle(request) {
      ensureWatcher()
      const id = request.headers.get('mcp-session-id')
      if (id !== null) {
        const entry = sessions.get(id)
        return entry ? delegate(entry, request) : sessionNotFound()
      }
      if (request.method !== 'POST') return jsonRpcError(400, -32000, 'Bad Request: Mcp-Session-Id header is required')
      return initialize(request)
    },
    closeAll,
    get size() {
      return sessions.size
    },
    tick,
    stop() {
      if (watcher === null) return
      timers.clearInterval(watcher)
      watcher = null
    },
  }
}

const GLOBAL_KEY = Symbol.for('opendeploy.mcp.httpSessions')

/** The Web_App's sessions, kept on globalThis so dev reloads keep one map (and one cap). */
export function getHttpSessions(): HttpSessions {
  const holder = globalThis as typeof globalThis & { [GLOBAL_KEY]?: HttpSessions }
  holder[GLOBAL_KEY] ??= createHttpSessions()
  return holder[GLOBAL_KEY]
}
