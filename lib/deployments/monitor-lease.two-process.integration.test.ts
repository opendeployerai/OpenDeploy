// Two `opendeploy mcp` processes on one SQLite file (task 18.6; R4.3, R4.6,
// R4.8, R4.13, R22.4, R28.7). Runs with `pnpm test:integration`, outside the
// default `vitest run`.
//
// Process A starts first and seeds the sample data; process B starts after A
// answers `initialize`. The test reads the monitor_lease row from the same
// file to see which process owns the lease (the row's pid is the child's
// pid), and checks:
//   - only A owns the lease while both run, and A keeps renewing it;
//   - a validation started in A is visible through get_job in B, and reaches a
//     final status while A is the only process running Job_Monitor ticks;
//   - B, subscribed to the deployment, is notified within 5 s of A's change;
//   - after A is killed (SIGKILL, no release), B owns the lease within 20 s,
//     and a validation started in B then reaches a final status.

import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DATABASE_FILE_NAME } from '@/lib/storage'
import { SqliteStorage } from '@/lib/storage/sqlite'
import { buildTestBundle, initializeRequest, spawnMcp, type McpChild } from '../../test/mcp-bundle'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>

const FINAL = new Set(['succeeded', 'failed', 'canceled'])
const TAKEOVER_BOUND_MS = 20_000
const NOTIFY_BOUND_MS = 5_000

let bundle: string
let tempRoot: string
let dataDir: string
let storage: SqliteStorage | null = null
const children: McpChild[] = []
const timings: Record<string, number> = {}

let nextId = 100
async function call(mcp: McpChild, name: string, args: Json): Promise<Json> {
  const id = nextId++
  mcp.send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })
  const response = await mcp.waitFor(id, 30_000)
  const result = response.result as Json | undefined
  if (!result || result.isError) throw new Error(`${name} failed: ${JSON.stringify(response)}`)
  return result.structuredContent as Json
}

async function request(mcp: McpChild, method: string, params: Json): Promise<Json> {
  const id = nextId++
  mcp.send({ jsonrpc: '2.0', id, method, params })
  const response = await mcp.waitFor(id, 30_000)
  if (response.error) throw new Error(`${method} failed: ${JSON.stringify(response.error)}`)
  return response.result as Json
}

async function start(label: string): Promise<McpChild> {
  const started = Date.now()
  const mcp = spawnMcp(bundle, { env: { OPENDEPLOY_DATA_DIR: dataDir, OPENDEPLOY_ORG_SOURCE: 'sample' } })
  children.push(mcp)
  mcp.send(initializeRequest(1))
  await mcp.waitFor(1, 120_000)
  mcp.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
  timings[`${label} start-up`] = Date.now() - started
  return mcp
}

const lease = async () => storage!.monitorLease.get()

async function until<T>(what: string, timeoutMs: number, probe: () => Promise<T | null | undefined | false>): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await probe()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
}

async function waitForFinalJob(mcp: McpChild, jobId: string): Promise<Json> {
  return until(`job ${jobId} to finish`, 60_000, async () => {
    const { job } = await call(mcp, 'get_job', { jobId })
    return FINAL.has(job.status) ? job : null
  })
}

const updatesFor = (mcp: McpChild, uri: string) =>
  mcp.lines().filter((line) => line.method === 'notifications/resources/updated' && (line as Json).params?.uri === uri).length

beforeAll(async () => {
  bundle = await buildTestBundle('two-process')
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-two-process-'))
  dataDir = path.join(tempRoot, 'data')
}, 120_000)

afterAll(async () => {
  for (const mcp of children) {
    if (mcp.child.exitCode === null && mcp.child.signalCode === null) {
      mcp.child.stdin.end()
      const timer = setTimeout(() => mcp.child.kill('SIGKILL'), 15_000)
      await mcp.exited
      clearTimeout(timer)
    }
  }
  storage?.close()
  process.stderr.write(`two-process lease timings (ms): ${JSON.stringify(timings)}\n`)
  await rm(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
}, 60_000)

describe('two opendeploy mcp processes on one Local_Database', () => {
  it('share one lease, jobs, and notifications, and the survivor takes over the lease', async () => {
    // A first: it creates the database and seeds the sample data.
    const a = await start('A')
    storage = new SqliteStorage({ path: path.join(dataDir, DATABASE_FILE_NAME) })
    const owned = await until('A to own the lease', 10_000, async () => {
      const row = await lease()
      return row?.pid === a.child.pid ? row : null
    })
    expect(owned.ownerKind).toBe('mcp-stdio')

    // Turn Agent_Access on, written by a third connection to the same file.
    await storage.agentSettings.set({ enabled: true })
    for (const env of await storage.environments.list()) await storage.accessLevels.set('environment', env.id, 'full-with-approval')

    const b = await start('B')

    // While both run, only A owns the lease, and it keeps renewing it (R4.3, R4.6).
    const firstRenew = (await lease())!.renewedAt
    await new Promise((resolve) => setTimeout(resolve, 6_000))
    const afterB = (await lease())!
    expect(afterB.pid).toBe(a.child.pid)
    expect(afterB.ownerId).toBe(owned.ownerId)
    expect(afterB.renewedAt).toBeGreaterThan(firstRenew)

    // A draft deployment made in A.
    const changes = await call(a, 'list_changes', { environment: 'Dev' })
    const changeId: string = changes.items[0].id
    const created = await call(a, 'create_deployment', { name: 'Two-process', target: 'QA', source: { environment: 'Dev' } })
    const deploymentId: string = created.deploymentId
    await call(a, 'select_changes', { deploymentId, changeIds: [changeId] })

    // B subscribes to the deployment; let B's detector pass a tick so the
    // select above is behind its cursor.
    const deploymentUri = `opendeploy://deployments/${encodeURIComponent(deploymentId)}`
    await request(b, 'resources/subscribe', { uri: deploymentUri })
    await new Promise((resolve) => setTimeout(resolve, 2_500))
    const updatesBefore = updatesFor(b, deploymentUri)

    // A starts the validation; B sees the Agent_Job and the notification.
    const changedAt = Date.now()
    const validation = await call(a, 'validate_deployment', { deploymentId, testLevel: 'NoTestRun' })
    const jobId: string = validation.jobId
    await until('B to be notified', NOTIFY_BOUND_MS + 1_000, async () => updatesFor(b, deploymentUri) > updatesBefore)
    timings['notification in B after change in A'] = Date.now() - changedAt
    expect(timings['notification in B after change in A']).toBeLessThanOrEqual(NOTIFY_BOUND_MS)

    const seen = await call(b, 'get_job', { jobId })
    expect(seen.job).toMatchObject({ kind: 'validation', deploymentId })

    // The job is tracked to a final status while A alone owns the lease (R4.8).
    const finishedUnderA = await waitForFinalJob(b, jobId)
    timings['validation final under A'] = Date.now() - changedAt
    expect(finishedUnderA.status).toBe('succeeded')
    expect((await lease())!.pid).toBe(a.child.pid)

    // Kill A without a release; B takes over within 20 s (R28.7).
    const killedAt = Date.now()
    a.child.kill('SIGKILL')
    await a.exited
    const takenOver = await until('B to own the lease', TAKEOVER_BOUND_MS + 5_000, async () => {
      const row = await lease()
      return row?.pid === b.child.pid ? row : null
    })
    timings['take-over after kill'] = Date.now() - killedAt
    expect(timings['take-over after kill']).toBeLessThanOrEqual(TAKEOVER_BOUND_MS)
    expect(takenOver.ownerId).not.toBe(owned.ownerId)

    // B now runs the Job_Monitor: a validation started in B reaches a final status.
    const second = await call(b, 'validate_deployment', { deploymentId, testLevel: 'NoTestRun' })
    const secondStarted = Date.now()
    const finishedUnderB = await waitForFinalJob(b, second.jobId)
    timings['validation final under B'] = Date.now() - secondStarted
    expect(finishedUnderB.status).toBe('succeeded')

    b.child.stdin.end()
    expect(await b.exited).toBe(0)
  }, 180_000)
})
