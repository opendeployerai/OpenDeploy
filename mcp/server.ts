// `createMcpServer`: one McpServer per MCP_Session, shared by the stdio entry
// (`mcp/stdio.ts`) and the HTTP route (`app/mcp/route.ts`) (R1.7 to R1.9,
// R24.6, R26.5).
//
// - Protocol floor (R1.7). SDK 1.32.2 has no `supportedProtocolVersions`
//   option and echoes any revision it knows back to 2024-10-07
//   (`mcp/sdk-protocol.test.ts`). So `connect` sets `transport.onmessage`
//   before the SDK connects (the SDK chains a handler that is already there)
//   to read the revision the client asked for in `initialize`. When it is
//   older than 2025-06-18, the initialize result names 2025-11-25 instead of
//   the SDK's echo, `oninitialized` reports the revision through
//   `onProtocolRefused`, and the transport closes once the initialize
//   response has been written (also when `initialized` arrived in the same
//   write). Tool calls of such a session are refused as protocol errors.
// - Tools. `tools/list` and `tools/call` are installed on the low-level
//   Server, advertising the catalog's own fields and JSON Schemas, and every
//   call goes through `dispatch`. An unknown tool name stays a protocol error.
// - Session (R1.8, R24.6). The Client_Identity is recorded at initialize; an
//   `agent_sessions` row is written then, heartbeated every 10 s, and removed
//   when the session closes.
// - Instructions (R1.9, R26.5) come from `buildServerInstructions`.
//
// This module must stay free of `lib/api/*` and `next/*` (cli/build.test.ts).
import { randomUUID } from 'node:crypto'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import {
  CallToolRequestSchema,
  ErrorCode,
  type JSONRPCMessage,
  ListToolsRequestSchema,
  McpError,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js'
import { getConfig } from '@/lib/config'
import { getStorage } from '@/lib/storage'
import type { OrgSourceMode, Storage } from '@/lib/storage/types'
import { createElicitationPort } from './approvals/elicitation'
import { serviceAvailable as defaultServiceAvailable } from './availability'
import { type DispatchDeps, type DispatchExtra, dispatch, type ProgressNotification, type SessionContext } from './pipeline'
import { registerPrompts } from './prompts'
import { createSessionLimiter } from './rate-limit'
import { isResourceVisible, registerResources } from './resources'
import { inputJsonSchema, outputJsonSchema } from './schema'
import { getMcpServices, type McpServices } from './services'
import { type ChangeDetector, getProcessChangeDetector, registerSubscriptions } from './subscriptions'
import type { AnyToolDefinition } from './tool'
import { TOOL_CATALOG } from './tools/index'

// --- Constants -------------------------------------------------------------------

export const SERVER_NAME = 'opendeploy'
export const SERVER_VERSION = '0.2.0'

/** The protocol revisions the server supports, newest first (R1.7). */
export const SUPPORTED_REVISIONS = ['2025-11-25', '2025-06-18'] as const

/** The oldest revision with output schemas, structured results, and elicitation (R1.7). */
export const PROTOCOL_FLOOR = '2025-06-18'

/** How often an open session renews its `agent_sessions` row (R24.6). */
export const SESSION_HEARTBEAT_MS = 10_000

export const SAMPLE_INSTRUCTIONS_PREFIX = 'Sample data is in use: no Salesforce org is contacted.'

/** A per-process id for `agent_sessions.owner_id`, as the lease ownerId. */
const PROCESS_OWNER_ID = randomUUID()

// --- Instructions ----------------------------------------------------------------

/**
 * The server instructions returned in `initialize` (R1.9, R26.5): the
 * Org_Data_Source in use and a pointer to `get_workflow_guide`. Sample mode
 * starts with SAMPLE_INSTRUCTIONS_PREFIX.
 */
export function buildServerInstructions(mode: OrgSourceMode): string {
  const source =
    mode === 'sample'
      ? 'The Org_Data_Source is sample: Environments, changes, and deployment jobs are simulated, and only data created in sample mode is returned.'
      : 'The Org_Data_Source is cli: OpenDeployer works with the Salesforce orgs authorized in the Salesforce CLI on this machine.'
  const lines = [
    source,
    'OpenDeployer deploys Salesforce metadata between Environments and, when set up, promotes User_Stories through a Local_Project pipeline.',
    'Call get_workflow_guide first: it explains the steps, what you may do at each access level, and which steps pause until the Local_User approves them in OpenDeployer.',
  ]
  return (mode === 'sample' ? [SAMPLE_INSTRUCTIONS_PREFIX, ...lines] : lines).join('\n')
}

/** True when `requested` is a revision older than the floor. Revisions are dates, so they compare as strings. */
export function isBelowProtocolFloor(requested: string): boolean {
  return requested < PROTOCOL_FLOOR
}

// --- Options ----------------------------------------------------------------------

export type SessionTimers = {
  setInterval(fn: () => void, ms: number): unknown
  clearInterval(handle: unknown): void
}

export type CreateMcpServerOptions = {
  transport: 'stdio' | 'http'
  /** Defaults to a random UUID. The HTTP adapter passes the `Mcp-Session-Id` it will issue. */
  sessionId?: string
  storage?: () => Storage
  services?: () => McpServices
  mode?: () => OrgSourceMode
  /** Epoch milliseconds. */
  now?: () => number
  timers?: SessionTimers
  /** `agent_sessions.owner_id`; defaults to a random id per process. */
  ownerId?: string
  version?: string
  /** Defaults to the process change detector. */
  detector?: ChangeDetector
  /** Defaults to TOOL_CATALOG. */
  catalog?: readonly AnyToolDefinition[]
  /** Further dispatch dependencies (outputCheck, serviceAvailable, audit, ...). */
  dispatch?: Omit<DispatchDeps, 'storage' | 'services' | 'mode' | 'now'>
  /** Called once, before the transport closes, when the client asked for a revision below the floor. */
  onProtocolRefused?: (requestedVersion: string) => void
  stderr?: (line: string) => void
}

export type McpServerHandle = {
  server: McpServer
  /** The context passed to every `dispatch` of this session. */
  session: SessionContext
  /** Connects the transport; use this rather than `server.connect` so the protocol floor applies. */
  connect(transport: Transport): Promise<void>
  close(): Promise<void>
  /** The revision the client asked for in `initialize`; null before it. */
  requestedProtocolVersion(): string | null
}

// --- Construction ----------------------------------------------------------------

const defaultTimers: SessionTimers = {
  setInterval: (fn, ms) => {
    const handle = setInterval(fn, ms)
    handle.unref?.()
    return handle
  },
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
}

export function createMcpServer(options: CreateMcpServerOptions): McpServerHandle {
  const storage = options.storage ?? getStorage
  const services = options.services ?? getMcpServices
  const mode = options.mode ?? (() => getConfig().orgSource)
  const now = options.now ?? Date.now
  const timers = options.timers ?? defaultTimers
  const ownerId = options.ownerId ?? PROCESS_OWNER_ID
  const catalog = options.catalog ?? TOOL_CATALOG
  const stderr = options.stderr ?? ((line: string) => process.stderr.write(`${line}\n`))
  const sessionId = options.sessionId ?? randomUUID()
  const available = options.dispatch?.serviceAvailable ?? defaultServiceAvailable

  const server = new McpServer(
    { name: SERVER_NAME, version: options.version ?? SERVER_VERSION },
    {
      instructions: buildServerInstructions(mode()),
      capabilities: {
        tools: { listChanged: false },
        resources: { subscribe: true, listChanged: false },
        prompts: { listChanged: false },
        logging: {},
      },
    },
  )
  const low = server.server

  const session: SessionContext = {
    id: sessionId,
    transport: options.transport,
    client: null,
    capabilities: undefined,
    limiter: createSessionLimiter({ now }),
    elicit: createElicitationPort(low, undefined),
  }

  // Resources, subscriptions, and prompts (R21, R22).
  registerResources(server, { services, storage, mode, now: () => new Date(now()) })
  registerPrompts(server, { storage, mode, available })
  const detector =
    options.detector ??
    getProcessChangeDetector({ storage, visible: (uri) => isResourceVisible(uri, { storage, mode }) })
  registerSubscriptions(server, { detector, sessionId })
  // McpServer's registration (and its constructor, for the declared `tools`)
  // merges `listChanged: true`; the lists are fixed.
  low.registerCapabilities({
    tools: { listChanged: false },
    resources: { listChanged: false },
    prompts: { listChanged: false },
  })

  // Tools (R10).
  const listed = advertisedTools(catalog)
  const byName = new Map(catalog.map((tool) => [tool.name, tool] as const))
  let requestedVersion: string | null = null
  let initializeId: string | number | null = null
  let initializeAnswered = false
  let closeAfterAnswer = false
  let refused = false

  const isRefusedRevision = () => requestedVersion !== null && isBelowProtocolFloor(requestedVersion)
  const closeRefused = () => void server.close().catch(() => undefined)

  low.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: listed() }))
  low.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    // Also covers a client that calls tools without sending `initialized`.
    if (refused || isRefusedRevision()) throw new McpError(ErrorCode.InvalidRequest, refusalMessage(requestedVersion ?? 'unknown'))
    const tool = byName.get(request.params.name)
    if (!tool) throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${request.params.name}`)
    refreshSession()
    const progressToken = request.params._meta?.progressToken ?? extra._meta?.progressToken
    const dispatchExtra: DispatchExtra = {
      session,
      signal: extra.signal,
      ...(progressToken !== undefined ? { progressToken } : {}),
      sendNotification: (notification: ProgressNotification) => extra.sendNotification(notification),
    }
    return dispatch(tool, request.params.arguments ?? {}, dispatchExtra, {
      ...options.dispatch,
      storage,
      services,
      mode,
      now,
      stderr: options.dispatch?.stderr ?? stderr,
    })
  })

  /** The Client_Identity and capabilities as reported at initialize (R1.8). */
  function refreshSession(): void {
    const info = low.getClientVersion()
    session.client = info ? { name: info.name, version: info.version } : null
    const capabilities = low.getClientCapabilities()
    if (capabilities !== session.capabilities) {
      session.capabilities = capabilities
      session.elicit = createElicitationPort(low, capabilities)
    }
  }

  // Session row (R24.6).
  let heartbeat: unknown = null
  let rowWritten = false
  let closed = false

  const logStorage = (what: string, error: unknown) => {
    try {
      stderr(`[opendeploy-mcp] could not ${what} the agent session row: ${error instanceof Error ? error.message : String(error)}`)
    } catch {
      // Logging must not throw.
    }
  }

  low.oninitialized = () => {
    refreshSession()
    if (isRefusedRevision()) {
      refused = true
      try {
        options.onProtocolRefused?.(requestedVersion!)
      } catch {
        // A failing callback must not keep the session open.
      }
      // The initialize response goes out first, even when `initialized`
      // arrived in the same write and is handled before it was sent.
      if (initializeAnswered) closeRefused()
      else closeAfterAnswer = true
      return
    }
    if (closed) return
    const at = now()
    rowWritten = true
    void storage()
      .agentSessions.upsert({
        sessionId,
        transport: options.transport,
        clientName: session.client?.name ?? null,
        clientVersion: session.client?.version ?? null,
        ownerId,
        startedAt: new Date(at).toISOString(),
        heartbeatAt: at,
      })
      .catch((error) => logStorage('write', error))
    heartbeat = timers.setInterval(() => {
      void storage()
        .agentSessions.heartbeat(sessionId, now())
        .catch((error) => logStorage('heartbeat', error))
    }, SESSION_HEARTBEAT_MS)
  }

  // Chained after the subscription cleanup that registerSubscriptions installed.
  const previousOnclose = low.onclose
  low.onclose = () => {
    previousOnclose?.()
    if (closed) return
    closed = true
    if (heartbeat !== null) {
      timers.clearInterval(heartbeat)
      heartbeat = null
    }
    if (rowWritten) {
      void storage()
        .agentSessions.remove(sessionId)
        .catch((error) => logStorage('remove', error))
    }
  }

  return {
    server,
    session,
    async connect(transport) {
      // The SDK calls a handler that is already set before its own (Protocol.connect).
      const previous = transport.onmessage
      transport.onmessage = (message, extra) => {
        observe(message)
        previous?.(message, extra)
      }
      // Protocol.connect keeps `send`; wrapping it lets a refused session close
      // only after its initialize response has been written.
      const send = transport.send.bind(transport)
      transport.send = async (message, sendOptions) => {
        const answersInitialize =
          !initializeAnswered && initializeId !== null && ('result' in message || 'error' in message) && message.id === initializeId
        try {
          await send(answersInitialize ? answerRefused(message) : message, sendOptions)
        } finally {
          if (answersInitialize) {
            initializeAnswered = true
            if (closeAfterAnswer) closeRefused()
          }
        }
      }
      await server.connect(transport)
    },
    close: () => server.close(),
    requestedProtocolVersion: () => requestedVersion,
  }

  function observe(message: JSONRPCMessage): void {
    if (!('method' in message) || message.method !== 'initialize' || !('id' in message)) return
    const version = (message.params as { protocolVersion?: unknown } | undefined)?.protocolVersion
    if (typeof version === 'string') requestedVersion = version
    initializeId = message.id
  }

  /**
   * The SDK echoes a known old revision; per the version negotiation rules the
   * server answers with the revision it supports, so the client can tell why
   * the session then closes.
   */
  function answerRefused(message: JSONRPCMessage): JSONRPCMessage {
    if (!isRefusedRevision() || !('result' in message)) return message
    return { ...message, result: { ...message.result, protocolVersion: SUPPORTED_REVISIONS[0] } }
  }
}

/** The stderr line the stdio entry writes for a refused revision. */
export function refusalMessage(requestedVersion: string): string {
  return (
    `opendeploy-mcp: the MCP client asked for protocol revision ${requestedVersion}; ` +
    `OpenDeployer needs ${SUPPORTED_REVISIONS.join(' or ')} (at least ${PROTOCOL_FLOOR}). Update the MCP client.`
  )
}

/** The `tools/list` entries, built once per catalog on first use. */
function advertisedTools(catalog: readonly AnyToolDefinition[]): () => Tool[] {
  let cached: Tool[] | null = null
  return () => {
    cached ??= catalog.map((tool) => ({
      name: tool.name,
      title: tool.title,
      description: tool.description,
      inputSchema: inputJsonSchema(tool.input) as Tool['inputSchema'],
      outputSchema: outputJsonSchema(tool.output) as NonNullable<Tool['outputSchema']>,
      annotations: { ...tool.annotations },
    }))
    return cached
  }
}
