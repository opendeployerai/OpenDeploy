// In-process MCP client harness (task 18.1; R28.1, R28.8).
//
// `createTestHarness` builds a real McpServer (`createMcpServer`) over the real
// domain services in sample mode and connects an SDK Client through
// `InMemoryTransport.createLinkedPair()`, so `initialize`, `tools/list`,
// `tools/call`, `resources/read`, and `prompts/get` run with no process or
// socket. It owns, and `dispose()` restores:
//
// - a fake clock: only `Date` is faked (`vi.useFakeTimers({ toFake: ['Date'] })`),
//   so every `Date.now()` in the domain follows it while promises and the
//   transport keep running. `advance(ms)` moves it and runs the Job_Monitor,
//   the approval expiry and Agent_Job stale sweeps, the change detector, and
//   the session timers in bounded steps.
// - deterministic ids: storage ids (`00000000-0000-4000-8000-000000000001`, ...) when the harness builds the
//   MemoryStorage, Agent_Job ids (`job_aaaaaaaaaaab`, ...), the session id, and
//   the owner id.
// - a temporary Data_Directory, HOME, and Git config; the real data directory
//   is never touched.
// - process-wide singletons: storage, org gateway (one SampleOrgGateway shared
//   by the tools and the Job_Monitor), MCP services, caches, env variables.
//
// CLI_Runner and Git_Runner spies: see `./runner-spies.ts` for the two
// `vi.mock` lines a test file adds; the harness exposes the shared state as
// `spies` and clears it on create.
//
// `createHttpHarness` drives the `/mcp` handler (`createMcpRouteHandler`, the
// function `app/mcp/route.ts` exports as POST, GET, and DELETE) with Web
// Request objects, over its own HttpSessions with fake timers and ids.
//
// One harness per test at a time: both factories set process-wide state.

import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import {
  type ClientCapabilities,
  ElicitRequestSchema,
  type ElicitRequest,
  type ElicitResult,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js'
import { vi } from 'vitest'

import * as approveRoute from '@/app/api/approvals/[id]/approve/route'
import * as rejectRoute from '@/app/api/approvals/[id]/reject/route'
import { setApprovalRecheckHook } from '@/lib/approvals/hooks'
import { setOrgDetailServiceForTests } from '@/lib/org-details/service'
import { resetConfigForTests } from '@/lib/config'
import { createJobMonitor, POLL_INTERVAL_MS, type JobMonitor } from '@/lib/deployments/job-monitor'
import { resetOrgRegistryForTests } from '@/lib/environments/registry'
import { seedSampleEnvironments, seedSampleGit } from '@/lib/pipeline/sample'
import { clearRetrieveJobsForTests } from '@/lib/projects/retrieve'
import { checkRequest } from '@/lib/request-guard'
import { setOrgGatewayForTests } from '@/lib/salesforce'
import { SampleOrgGateway } from '@/lib/salesforce/sample-gateway'
import { resetStorageForTests, setStorageForTests, type Storage } from '@/lib/storage'
import { MemoryStorage } from '@/lib/storage/memory'
import type { AgentAccessLevel } from '@/lib/storage/types'

import { createMcpRouteHandler } from '../http/handler'
import { createHttpSessions, type HttpSessions } from '../http/sessions'
import { createTokenService } from '../http/token'
import { createAgentJobService, newJobId } from '../jobs/service'
import { isResourceVisible } from '../resources'
import { createMcpServer, type McpServerHandle } from '../server'
import { createWiredMcpServices, getMcpServices, resetMcpServicesForTests, setMcpServicesForTests } from '../services'
import { createChangeDetector, resetProcessChangeDetector, type ChangeDetector } from '../subscriptions'
import { clearComparisonsForTests } from '../tools/comparison-store'
import { resetRunnerSpies, runnerSpies, type RunnerSpies } from './runner-spies'

// --- Shared pieces -------------------------------------------------------------------

export const HARNESS_START = Date.parse('2026-05-04T12:00:00.000Z')
export const HARNESS_PORT = 3000

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Json = Record<string, any>

/** A tool answer: the structured result, or the typed tool error. */
export type ToolAnswer =
  | { ok: true; value: Json; raw: CallToolResult }
  | { ok: false; errorCode: string; message: string; error: Json; raw: CallToolResult }

/** A route answer: status and parsed JSON body. */
export type RouteAnswer = { status: number; body: Json }

export type ElicitationResponder = (params: ElicitRequest['params']) => ElicitResult | Promise<ElicitResult>

type FakeInterval = { fn: () => void; ms: number; next: number; active: boolean }

/** setInterval/clearInterval that only fire from `fire(at)`. */
function createManualTimers(now: () => number) {
  const timers: FakeInterval[] = []
  return {
    timers: {
      setInterval: (fn: () => void, ms: number) => {
        const timer: FakeInterval = { fn, ms, next: now() + ms, active: true }
        timers.push(timer)
        return timer
      },
      clearInterval: (handle: unknown) => {
        if (handle) (handle as FakeInterval).active = false
      },
    },
    fire(at: number): void {
      for (const timer of timers) {
        while (timer.active && timer.ms > 0 && timer.next <= at) {
          timer.next += timer.ms
          timer.fn()
        }
      }
    },
  }
}

/** Lets promise chains started by a tick settle; real timers are not faked. */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

/**
 * 8 big-endian bytes of `n << 4`, so `newJobId` (which reads the top 60 bits)
 * mints a valid, deterministic id: 1 is `job_aaaaaaaaaaab`, 2 `job_aaaaaaaaaaac`.
 */
function counterBytes(n: number): Uint8Array {
  const bytes = new Uint8Array(8)
  let rest = n * 16
  for (let i = 7; i >= 0 && rest > 0; i--) {
    bytes[i] = rest % 256
    rest = Math.floor(rest / 256)
  }
  return bytes
}

function gitInstalled(): boolean {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

const ENV_KEYS = ['HOME', 'USERPROFILE', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'OPENDEPLOY_ORG_SOURCE', 'OPENDEPLOY_DATA_DIR'] as const

type Isolation = { base: string; dataDir: string; restore(): Promise<void> }

/** A temp base folder, sample-mode env, an isolated HOME and Git config, and reset singletons. */
async function isolate(prefix: string, storage: Storage, now: number): Promise<Isolation> {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(now)
  const base = await realpath(await mkdtemp(path.join(os.tmpdir(), prefix)))
  const home = path.join(base, 'home')
  const dataDir = path.join(base, 'data')
  await mkdir(home)
  await mkdir(dataDir)
  const globalConfig = path.join(home, '.gitconfig')
  await writeFile(globalConfig, '[core]\n\tautocrlf = false\n')
  const saved: Record<string, string | undefined> = {}
  for (const key of ENV_KEYS) saved[key] = process.env[key]
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.GIT_CONFIG_GLOBAL = globalConfig
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  process.env.OPENDEPLOY_ORG_SOURCE = 'sample'
  process.env.OPENDEPLOY_DATA_DIR = dataDir
  const resetSingletons = () => {
    resetConfigForTests()
    resetOrgRegistryForTests()
    resetMcpServicesForTests()
    resetProcessChangeDetector()
    setOrgDetailServiceForTests()
    clearComparisonsForTests()
    clearRetrieveJobsForTests()
  }
  resetSingletons()
  setStorageForTests(storage)

  return {
    base,
    dataDir,
    async restore() {
      setApprovalRecheckHook(null)
      setOrgGatewayForTests(null)
      resetStorageForTests()
      resetSingletons()
      for (const key of ENV_KEYS) {
        if (saved[key] === undefined) delete process.env[key]
        else process.env[key] = saved[key]
      }
      resetConfigForTests()
      vi.useRealTimers()
      // Let simulated runs started by the tools settle before the folders go.
      await new Promise((resolve) => setTimeout(resolve, 50))
      await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    },
  }
}

/** A MemoryStorage on the fake clock with counter ids. */
function deterministicStorage(): MemoryStorage {
  let n = 0
  // UUID-shaped: deployment ids name staging folders, which must look like UUIDs.
  return new MemoryStorage({
    now: () => new Date(Date.now()),
    newId: () => `00000000-0000-4000-8000-${(++n).toString(16).padStart(12, '0')}`,
  })
}

// --- createTestHarness ----------------------------------------------------------------

export type TestHarnessOptions = {
  mode: 'sample'
  /** Defaults to a MemoryStorage with counter ids on the fake clock. */
  storage?: Storage
  /** Start of the fake clock, epoch ms. Defaults to HARNESS_START. */
  now?: number
  /** Declared by the fake MCP_Client. An `elicitationResponder` adds `elicitation: {}`. */
  clientCapabilities?: ClientCapabilities
  /** Answers the server's `elicitation/create` requests (R28.8). */
  elicitationResponder?: ElicitationResponder
  /**
   * What to seed: 'git' runs `seedSampleGit` (falls back to 'environments' when
   * Git is missing), 'environments' runs `seedSampleEnvironments`, 'none' seeds
   * nothing. Defaults to 'git'.
   */
  seed?: 'git' | 'environments' | 'none'
  /** Applied to every seeded Environment and project. Defaults to 'full-with-approval'. `null` sets none. */
  accessLevel?: AgentAccessLevel | null
  /** Agent_Access on. Defaults to true. */
  agentAccess?: boolean
  clientInfo?: { name: string; version: string }
  /** Collects the server's stderr lines; defaults to dropping them. */
  stderr?: (line: string) => void
}

export type TestHarness = {
  client: Client
  handle: McpServerHandle
  storage: Storage
  gateway: SampleOrgGateway
  monitor: JobMonitor
  detector: ChangeDetector
  /** The seeded sample project's id, or null when Git was missing or not seeded. */
  projectId: string | null
  /** The temporary Data_Directory. */
  dataDir: string
  /** A temporary folder tests may write into (for create_project and the like). */
  workDir: string
  sessionId: string
  spies: RunnerSpies
  /** The fake clock, epoch ms. */
  now(): number
  instructions(): string | undefined
  callTool(name: string, args?: Json): Promise<ToolAnswer>
  listTools(): ReturnType<Client['listTools']>
  readResource(uri: string): ReturnType<Client['readResource']>
  getPrompt(name: string, args?: Record<string, string>): ReturnType<Client['getPrompt']>
  /** Moves the fake clock by `ms` and runs the background work at each step. */
  advance(ms: number): Promise<void>
  /** The Local_User, through the approval route handlers with a valid Host and Origin. */
  human: {
    approve(approvalId: string, typedLabel: string): Promise<RouteAnswer>
    reject(approvalId: string): Promise<RouteAnswer>
  }
  dispose(): Promise<void>
}

/** At most this many tick steps per `advance` call, so a 24 h advance stays fast. */
const MAX_ADVANCE_STEPS = 20

export async function createTestHarness(options: TestHarnessOptions): Promise<TestHarness> {
  if (options.mode !== 'sample') throw new Error('createTestHarness supports sample mode only')
  const storage = options.storage ?? deterministicStorage()
  const iso = await isolate('od-mcp-harness-', storage, options.now ?? HARNESS_START)
  resetRunnerSpies()
  const stderr = options.stderr ?? (() => {})
  const now = () => Date.now()
  try {
    const gateway = new SampleOrgGateway({ now })
    setOrgGatewayForTests(gateway)

    // The process-wide services, with a job service that mints deterministic ids.
    const wired = createWiredMcpServices()
    let jobCount = 0
    wired.jobs = createAgentJobService({
      storage: () => storage,
      now,
      ownerId: 'harness-owner',
      newId: () => newJobId(() => counterBytes(++jobCount)),
      cancelDeployment: (id) => wired.deployments.cancel(id),
      cancelValidation: (id) => wired.deployments.cancelValidation(id),
      cancelPromotion: (projectId, promotionId) => wired.promotions.cancel(projectId, promotionId),
      stderr,
    })
    setMcpServicesForTests(wired)

    await storage.agentSettings.set({ enabled: options.agentAccess ?? true })
    let projectId: string | null = null
    const seed = options.seed ?? 'git'
    if (seed === 'git' && gitInstalled()) {
      const seeded = await seedSampleGit()
      if (seeded.status !== 'seeded') throw new Error(`The sample project was not seeded: ${JSON.stringify(seeded)}`)
      projectId = seeded.projectId
    } else if (seed !== 'none') {
      await seedSampleEnvironments()
    }
    const level = options.accessLevel === undefined ? 'full-with-approval' : options.accessLevel
    if (level !== null) {
      for (const env of await storage.environments.list()) await storage.accessLevels.set('environment', env.id, level)
      for (const project of await storage.projects.list({ mode: 'sample' })) await storage.accessLevels.set('project', project.id, level)
    }

    const workDir = path.join(iso.base, 'work')
    await mkdir(workDir)

    const manual = createManualTimers(now)
    const noTimers = { setInterval: () => null, clearInterval: () => {} }
    const store = () => storage
    const detector = createChangeDetector({
      storage: store,
      now,
      timers: noTimers,
      log: stderr,
      visible: (uri) => isResourceVisible(uri, { storage: store, mode: () => 'sample' }),
    })
    detector.start()
    const monitor = createJobMonitor({ storage: store, gateway: async () => gateway, now, dataDir: () => iso.dataDir, log: () => {} })

    const sessionId = 'harness-session'
    const handle = createMcpServer({
      transport: 'stdio',
      sessionId,
      storage: store,
      mode: () => 'sample',
      now,
      timers: manual.timers,
      ownerId: 'harness-owner',
      detector,
      stderr,
    })

    const capabilities: ClientCapabilities = {
      ...options.clientCapabilities,
      ...(options.elicitationResponder && !options.clientCapabilities?.elicitation ? { elicitation: {} } : {}),
    }
    const client = new Client(options.clientInfo ?? { name: 'harness-client', version: '1.0.0' }, { capabilities })
    if (options.elicitationResponder) {
      const responder = options.elicitationResponder
      client.setRequestHandler(ElicitRequestSchema, async (request) => responder(request.params))
    }
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await Promise.all([handle.connect(serverSide), client.connect(clientSide)])

    async function runBackground(): Promise<void> {
      const services = getMcpServices()
      await monitor.tick()
      await services.approvals.expireDue()
      await services.jobs.sweep()
      await detector.tick()
      manual.fire(now())
      await settle()
    }

    async function routeAnswer(response: Response): Promise<RouteAnswer> {
      const text = await response.text()
      return { status: response.status, body: text ? (JSON.parse(text) as Json) : {} }
    }

    /** A POST the browser UI would send: Host and Origin are this machine's, checked as `proxy.ts` does. */
    function uiPost(pathname: string, body?: unknown): Request {
      const host = `127.0.0.1:${HARNESS_PORT}`
      const origin = `http://${host}`
      const guard = checkRequest({ method: 'POST', host, origin, port: HARNESS_PORT })
      if (!guard.ok) throw new Error(`the harness built a request the proxy rejects: ${guard.reason}`)
      return new Request(`${origin}${pathname}`, {
        method: 'POST',
        headers: { host, origin, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    }
    const ctx = (id: string) => ({ params: Promise.resolve({ id }) })

    let disposed = false
    const harness: TestHarness = {
      client,
      handle,
      storage,
      gateway,
      monitor,
      detector,
      projectId,
      dataDir: iso.dataDir,
      workDir,
      sessionId,
      spies: runnerSpies,
      now,
      instructions: () => client.getInstructions(),
      async callTool(name, args = {}) {
        const raw = (await client.callTool({ name, arguments: args })) as CallToolResult
        const content = (raw.structuredContent ?? {}) as Json
        return raw.isError
          ? { ok: false, errorCode: String(content.errorCode), message: String(content.message), error: content, raw }
          : { ok: true, value: content, raw }
      },
      listTools: () => client.listTools(),
      readResource: (uri) => client.readResource({ uri }),
      getPrompt: (name, args) => client.getPrompt({ name, ...(args ? { arguments: args } : {}) }),
      async advance(ms) {
        if (!(ms >= 0)) throw new Error('advance needs a non-negative number of milliseconds')
        const target = now() + ms
        const step = Math.max(POLL_INTERVAL_MS, Math.ceil(ms / MAX_ADVANCE_STEPS))
        while (now() < target) {
          vi.setSystemTime(Math.min(now() + step, target))
          await runBackground()
        }
        if (ms === 0) await runBackground()
      },
      human: {
        async approve(approvalId, typedLabel) {
          return routeAnswer(await approveRoute.POST(uiPost(`/api/approvals/${approvalId}/approve`, { typedLabel }), ctx(approvalId)))
        },
        async reject(approvalId) {
          return routeAnswer(await rejectRoute.POST(uiPost(`/api/approvals/${approvalId}/reject`), ctx(approvalId)))
        },
      },
      async dispose() {
        if (disposed) return
        disposed = true
        await client.close().catch(() => undefined)
        await handle.close().catch(() => undefined)
        detector.stop()
        monitor.stop()
        await iso.restore()
      },
    }
    return harness
  } catch (error) {
    await iso.restore().catch(() => undefined)
    throw error
  }
}

// --- createHttpHarness ----------------------------------------------------------------

export type HttpHarnessOptions = {
  /** Defaults to a MemoryStorage with counter ids on the fake clock. */
  storage?: Storage
  now?: number
  port?: number
  /** `http_enabled`. Defaults to true. */
  httpEnabled?: boolean
  /** Defaults to MAX_HTTP_SESSIONS. */
  maxSessions?: number
}

export type HttpRequestInit = {
  method?: 'POST' | 'GET' | 'DELETE'
  /** A JSON-RPC message (serialized) or a raw body. Defaults to an `initialize` for POST. */
  body?: Json | string | null
  /** Bearer token; `null` sends no Authorization header. Defaults to the issued token. */
  token?: string | null
  /** Defaults to none. */
  origin?: string | null
  /** Defaults to `127.0.0.1:<port>`. */
  host?: string
  sessionId?: string
  headers?: Record<string, string>
}

export type HttpHarness = {
  storage: Storage
  /** The issued Agent_Token. */
  token: string
  port: number
  host: string
  sessions: HttpSessions
  /** The `/mcp` handler, as `app/mcp/route.ts` exports it. */
  POST(request: Request): Promise<Response>
  DELETE(request: Request): Promise<Response>
  GET(request: Request): Promise<Response>
  /** Builds a `/mcp` Request with the harness defaults. */
  request(init?: HttpRequestInit): Request
  /** Sends `request(init)` to the handler. */
  send(init?: HttpRequestInit): Promise<Response>
  /** POSTs an `initialize`; returns the response and the issued `Mcp-Session-Id`. */
  initialize(init?: Omit<HttpRequestInit, 'method' | 'body'>): Promise<{ response: Response; sessionId: string | null }>
  /** DELETEs a session. */
  deleteSession(sessionId: string, init?: Omit<HttpRequestInit, 'method' | 'body' | 'sessionId'>): Promise<Response>
  /** A real SDK client whose fetch calls the handler. */
  connectClient(name?: string): Promise<Client>
  now(): number
  /** Moves the fake clock and fires the session watcher. */
  advance(ms: number): Promise<void>
  dispose(): Promise<void>
}

export function initializeMessage(id: number | string = 1, clientInfo = { name: 'http-harness', version: '1.0.0' }): Json {
  return { jsonrpc: '2.0', id, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo } }
}

export async function createHttpHarness(options: HttpHarnessOptions = {}): Promise<HttpHarness> {
  const storage = options.storage ?? deterministicStorage()
  const iso = await isolate('od-mcp-http-harness-', storage, options.now ?? HARNESS_START)
  const now = () => Date.now()
  const port = options.port ?? HARNESS_PORT
  const host = `127.0.0.1:${port}`
  const url = `http://${host}/mcp`
  try {
    setOrgGatewayForTests(new SampleOrgGateway({ now }))
    await storage.agentSettings.set({ enabled: true, httpEnabled: options.httpEnabled ?? true })
    const token = (await createTokenService({ storage }).rotate()).token
    await seedSampleEnvironments()

    const manual = createManualTimers(now)
    const noTimers = { setInterval: () => null, clearInterval: () => {} }
    const store = () => storage
    const detector = createChangeDetector({ storage: store, now, timers: noTimers, log: () => {} })
    let sessionCount = 0
    const sessions = createHttpSessions({
      storage: store,
      now,
      timers: manual.timers,
      generateId: () => `http-session-${++sessionCount}`,
      ...(options.maxSessions !== undefined ? { maxSessions: options.maxSessions } : {}),
      createServer: (sessionId) =>
        createMcpServer({
          transport: 'http',
          sessionId,
          storage: store,
          mode: () => 'sample',
          now,
          timers: noTimers,
          ownerId: 'harness-owner',
          detector,
          stderr: () => {},
        }),
      stderr: () => {},
    })
    const handler = createMcpRouteHandler({ storage: store, port: () => port, sessions: () => sessions, stderr: () => {} })
    const clients: Client[] = []

    function request(init: HttpRequestInit = {}): Request {
      const method = init.method ?? 'POST'
      const headers: Record<string, string> = {
        host: init.host ?? host,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      }
      const bearer = init.token === undefined ? token : init.token
      if (bearer !== null) headers.authorization = `Bearer ${bearer}`
      if (init.origin) headers.origin = init.origin
      if (init.sessionId) headers['mcp-session-id'] = init.sessionId
      Object.assign(headers, init.headers)
      let body: string | null = null
      if (method === 'POST') {
        const raw = init.body === undefined ? initializeMessage() : init.body
        body = raw === null ? null : typeof raw === 'string' ? raw : JSON.stringify(raw)
      }
      return new Request(url, { method, headers, body })
    }

    const harness: HttpHarness = {
      storage,
      token,
      port,
      host,
      sessions,
      POST: handler,
      DELETE: handler,
      GET: handler,
      request,
      send: (init) => handler(request(init)),
      async initialize(init = {}) {
        const response = await handler(request({ ...init, method: 'POST', body: initializeMessage() }))
        return { response, sessionId: response.headers.get('mcp-session-id') }
      },
      deleteSession: (sessionId, init = {}) => handler(request({ ...init, method: 'DELETE', sessionId })),
      async connectClient(name = 'http-harness-client') {
        const transport = new StreamableHTTPClientTransport(new URL(url), {
          requestInit: { headers: { authorization: `Bearer ${token}` } },
          fetch: async (input, init) => {
            const headers = new Headers(init?.headers)
            headers.set('host', host)
            return handler(new Request(input, { ...init, headers }))
          },
        })
        const client = new Client({ name, version: '1.0.0' })
        clients.push(client)
        await client.connect(transport)
        return client
      },
      now,
      async advance(ms) {
        vi.setSystemTime(now() + ms)
        manual.fire(now())
        await settle()
      },
      async dispose() {
        for (const client of clients) await client.close().catch(() => undefined)
        await sessions.closeAll('test end').catch(() => undefined)
        sessions.stop()
        detector.stop()
        await iso.restore()
      },
    }
    return harness
  } catch (error) {
    await iso.restore().catch(() => undefined)
    throw error
  }
}
