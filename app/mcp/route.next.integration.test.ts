// `/mcp` over a real `next start` (task 18.5; R2.2, R2.3, R3.6, R16.6, R28.6).
// Runs with `pnpm test:integration`, outside the default `vitest run`.
//
// Needs a production build. beforeAll runs `next build` when `.next/BUILD_ID`
// is missing or older than a source file under app/, lib/, mcp/ (or always
// with OPENDEPLOY_IT_REBUILD=1; OPENDEPLOY_IT_NO_BUILD=1 never builds). When
// no usable build exists the test is skipped with the reason.
//
// The server runs in sample mode on a free port with a temp Data_Directory and
// HOME. The test turns HTTP on through PATCH /api/agent/settings (valid Host
// and Origin, as the screens send), sets every Environment to
// full-with-approval, then drives an SDK Client over
// StreamableHTTPClientTransport: initialize, a validation, wait_for_job with a
// progress token (a progress notification must arrive before the call ends),
// DELETE, and finally HTTP off with a second session closed within 5 s.

import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>

const ROOT = path.resolve(__dirname, '..', '..')
const NEXT_BIN = createRequire(path.join(ROOT, 'package.json')).resolve('next/dist/bin/next')
const BUILD_ID = path.join(ROOT, '.next', 'BUILD_ID')
const BUILD_TIMEOUT_MS = 600_000
const CLOSE_BOUND_MS = 5_000

const timings: Record<string, number> = {}
let skipReason: string | null = null
let server: ChildProcess | null = null
let serverLog = ''
let tempRoot = ''
let base = ''
let origin = ''
let token = ''
const clients: Client[] = []

/** Newest mtime of the non-test sources the build compiles. */
function newestSourceMtime(): number {
  let newest = 0
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules' && !entry.name.startsWith('.')) walk(full)
      } else if (/\.(tsx?|css)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
        newest = Math.max(newest, statSync(full).mtimeMs)
      }
    }
  }
  for (const dir of ['app', 'lib', 'mcp', 'components']) if (existsSync(path.join(ROOT, dir))) walk(path.join(ROOT, dir))
  for (const file of ['proxy.ts', 'instrumentation.ts', 'next.config.ts', 'next.config.mjs']) {
    const full = path.join(ROOT, file)
    if (existsSync(full)) newest = Math.max(newest, statSync(full).mtimeMs)
  }
  return newest
}

/** Builds when needed; returns null when a usable build exists, else why not. */
function ensureBuild(): string | null {
  const have = existsSync(BUILD_ID)
  if (process.env.OPENDEPLOY_IT_NO_BUILD === '1') return have ? null : 'no .next/BUILD_ID; run `pnpm build` first'
  const stale = !have || process.env.OPENDEPLOY_IT_REBUILD === '1' || statSync(BUILD_ID).mtimeMs < newestSourceMtime()
  if (!stale) return null
  const started = Date.now()
  const result = spawnSync(process.execPath, [NEXT_BIN, 'build'], {
    cwd: ROOT,
    env: { ...process.env, NEXT_TELEMETRY_DISABLED: '1' },
    encoding: 'utf8',
    timeout: BUILD_TIMEOUT_MS,
  })
  timings['next build'] = Date.now() - started
  if (result.status !== 0) {
    const tail = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.trim().split(/\r?\n/).slice(-15).join('\n')
    return `next build failed (${result.error?.message ?? `exit ${result.status}`}) after ${timings['next build']} ms:\n${tail}`
  }
  return existsSync(BUILD_ID) ? null : 'next build finished without .next/BUILD_ID'
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer()
    probe.unref()
    probe.on('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      probe.close(() => (address && typeof address === 'object' ? resolve(address.port) : reject(new Error('no port'))))
    })
  })
}

async function until<T>(what: string, timeoutMs: number, probe: () => Promise<T | null | undefined | false>): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await probe().catch(() => null)
    if (value) return value
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}\n${serverLog.slice(-3000)}`)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

/** A request the screens would send: this machine's Host (fetch sets it from the URL) and Origin. */
async function api(method: 'GET' | 'PATCH' | 'PUT', pathname: string, body?: Json): Promise<Json> {
  const response = await fetch(`${base}${pathname}`, {
    method,
    headers: { origin, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`${method} ${pathname}: ${response.status} ${text}`)
  return text ? (JSON.parse(text) as Json) : {}
}

async function connect(name: string): Promise<{ client: Client; transport: StreamableHTTPClientTransport }> {
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  })
  const client = new Client({ name, version: '1.0.0' })
  clients.push(client)
  await client.connect(transport)
  return { client, transport }
}

async function tool(client: Client, name: string, args: Json): Promise<Json> {
  const result = (await client.callTool({ name, arguments: args }, undefined, { timeout: 60_000 })) as CallToolResult
  if (result.isError) throw new Error(`${name} failed: ${JSON.stringify(result.structuredContent ?? result.content)}`)
  return result.structuredContent as Json
}

const liveHttpSessions = async () =>
  ((await api('GET', '/api/agent/sessions')).sessions as Json[]).filter((s) => s.transport === 'http').map((s) => String(s.id))

function killServer(): Promise<void> {
  const child = server
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
  if (process.platform === 'win32' && child.pid) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
  else child.kill('SIGTERM')
  const timer = setTimeout(() => child.kill('SIGKILL'), 10_000)
  return exited.finally(() => clearTimeout(timer))
}

beforeAll(async () => {
  skipReason = ensureBuild()
  if (skipReason) return

  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-next-mcp-'))
  const home = path.join(tempRoot, 'home')
  const dataDir = path.join(tempRoot, 'data')
  await mkdir(home)
  await mkdir(dataDir)
  const gitConfig = path.join(home, '.gitconfig')
  await writeFile(gitConfig, '[core]\n\tautocrlf = false\n')

  const port = await freePort()
  base = `http://127.0.0.1:${port}`
  origin = base
  const started = Date.now()
  server = spawn(process.execPath, [NEXT_BIN, 'start', '-p', String(port), '-H', '127.0.0.1'], {
    cwd: ROOT,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      NEXT_TELEMETRY_DISABLED: '1',
      PORT: String(port),
      OPENDEPLOY_ORG_SOURCE: 'sample',
      OPENDEPLOY_DATA_DIR: dataDir,
      HOME: home,
      USERPROFILE: home,
      GIT_CONFIG_GLOBAL: gitConfig,
      GIT_CONFIG_NOSYSTEM: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  server.stdout?.on('data', (chunk) => (serverLog += String(chunk)))
  server.stderr?.on('data', (chunk) => (serverLog += String(chunk)))
  // Ready once the guarded API answers, and the sample Environments are seeded.
  await until('next start to serve the sample Environments', 60_000, async () => {
    const access = await api('GET', '/api/agent/access')
    return (access.environments as Json[]).length > 0
  })
  timings['next start ready'] = Date.now() - started
}, BUILD_TIMEOUT_MS + 90_000)

afterAll(async () => {
  for (const client of clients) await client.close().catch(() => undefined)
  await killServer()
  process.stderr.write(`next start /mcp timings (ms): ${JSON.stringify(timings)}\n`)
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
}, 60_000)

describe('/mcp on next start', () => {
  it('serves initialize, a tool call with progress, DELETE, and closes sessions when HTTP turns off', async (ctx) => {
    if (skipReason) {
      process.stderr.write(`skipping the next start /mcp test: ${skipReason}\n`)
      ctx.skip(skipReason)
      return
    }

    // Off by default: 404 even before a token exists (R2.2).
    expect((await fetch(`${base}/mcp`, { method: 'POST' })).status).toBe(404)

    // HTTP on returns the token once; Agent_Access on with full-with-approval levels.
    const turnedOn = await api('PATCH', '/api/agent/settings', { enabled: true, httpEnabled: true })
    token = String(turnedOn.token)
    expect(token.length).toBeGreaterThan(20)
    const access = await api('GET', '/api/agent/access')
    for (const env of access.environments as Json[]) {
      await api('PUT', `/api/agent/access/environment/${encodeURIComponent(env.id)}`, { level: 'full-with-approval' })
    }

    // initialize (R2.3).
    let at = Date.now()
    const { client, transport } = await connect('next-start-a')
    timings.initialize = Date.now() - at
    expect(transport.sessionId).toBeTruthy()
    expect(client.getServerVersion()?.name).toBeTruthy()

    // A validation, then wait_for_job with a progress token: a progress
    // notification arrives before the call returns (R16.6).
    const changes = await tool(client, 'list_changes', { environment: 'Dev' })
    const created = await tool(client, 'create_deployment', { name: 'HTTP it', target: 'QA', source: { environment: 'Dev' } })
    const deploymentId = String(created.deploymentId)
    await tool(client, 'select_changes', { deploymentId, changeIds: [changes.items[0].id] })
    const validation = await tool(client, 'validate_deployment', { deploymentId, testLevel: 'NoTestRun' })
    const progressAt: number[] = []
    at = Date.now()
    const waited = (await client.callTool({ name: 'wait_for_job', arguments: { jobId: validation.jobId, timeoutSeconds: 60 } }, undefined, {
      timeout: 90_000,
      onprogress: () => void progressAt.push(Date.now()),
    })) as CallToolResult
    const endedAt = Date.now()
    timings.wait_for_job = endedAt - at
    expect(waited.isError).toBeFalsy()
    expect((waited.structuredContent as Json).settled).toBe(true)
    expect(progressAt.length).toBeGreaterThan(0)
    expect(progressAt[0]).toBeLessThanOrEqual(endedAt)

    // DELETE ends the session; its id is then unknown (404).
    const deletedId = transport.sessionId!
    await transport.terminateSession()
    const after = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'mcp-session-id': deletedId,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list' }),
    })
    expect(after.status).toBe(404)

    // A new session, closed within 5 s of HTTP turning off (R3.6).
    const second = await connect('next-start-b')
    const secondId = second.transport.sessionId!
    await until('the second session to be live', 10_000, async () => (await liveHttpSessions()).includes(secondId))
    const offAt = Date.now()
    await api('PATCH', '/api/agent/settings', { httpEnabled: false })
    await until('the second session to close', CLOSE_BOUND_MS + 2_000, async () => !(await liveHttpSessions()).includes(secondId))
    timings['session closed after HTTP off'] = Date.now() - offAt
    expect(timings['session closed after HTTP off']).toBeLessThanOrEqual(CLOSE_BOUND_MS)
    // The closed session is refused (404 while HTTP is off).
    expect(await second.client.listTools().then(() => 'answered', () => 'refused')).toBe('refused')
  }, 180_000)
})
