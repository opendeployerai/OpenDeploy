// Spawn tests of the built `opendeploy mcp` (R1.3, R1.5, R1.6, R1.7): stdout
// carries only JSON-RPC while code inside the process logs, start-up failures
// exit 1 with a clear stderr line, and the server works with no Web_App.
//
// No test here starts the Web_App: each process gets a fresh Data_Directory
// that no other process has opened.

import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DATABASE_FILE_NAME } from '@/lib/storage'
import { openDatabase } from '@/lib/storage/sqlite/migrate'
import { buildTestBundle, initializeRequest, spawnMcp } from '../test/mcp-bundle'

let bundle: string
let tempRoot: string

beforeAll(async () => {
  bundle = await buildTestBundle('spawn')
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-mcp-spawn-'))
}, 120_000)

afterAll(async () => {
  await rm(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

let dirs = 0
async function freshDataDir(): Promise<string> {
  const dir = path.join(tempRoot, `data-${++dirs}`)
  await mkdir(dir, { recursive: true })
  return dir
}

const sampleEnv = (dataDir: string) => ({ OPENDEPLOY_DATA_DIR: dataDir, OPENDEPLOY_ORG_SOURCE: 'sample' })

// Runs inside the server process. Once `protectStdout` has replaced
// console.log, it logs through every guarded console method and writes to
// process.stdout directly every 10 ms, so the noise interleaves with start-up
// and with the frames of every request.
const NOISE_PRELUDE = `
const originalLog = console.log
const noise = setInterval(() => {
  if (console.log === originalLog) return
  console.log('stray console.log', { from: 'inside the server process' })
  console.info('stray console.info')
  console.debug('stray console.debug')
  console.warn('stray console.warn')
  process.stdout.write('stray process.stdout.write\\n')
}, 10)
noise.unref()
`

describe('opendeploy mcp (spawned bundle)', () => {
  it('keeps stdout to JSON-RPC lines while the process logs through console.log (R1.3)', async () => {
    const mcp = spawnMcp(bundle, { env: sampleEnv(await freshDataDir()), prelude: NOISE_PRELUDE })

    mcp.send(initializeRequest(1))
    await mcp.waitFor(1)
    mcp.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    mcp.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    mcp.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_workflow_guide', arguments: {} } })
    await mcp.waitFor(2)
    await mcp.waitFor(3)
    mcp.child.stdin.end()

    expect(await mcp.exited).toBe(0)
    // `lines()` parses every non-empty stdout line; a stray log line would throw here.
    const lines = mcp.lines()
    expect(lines.length).toBeGreaterThanOrEqual(3)
    for (const line of lines) expect(line.jsonrpc).toBe('2.0')
    expect(mcp.stdout()).not.toContain('stray')
    expect(mcp.stderr()).toContain("stray console.log { from: 'inside the server process' }")
    expect(mcp.stderr()).toContain('stray process.stdout.write')
  }, 120_000)

  it('serves tools/list and tools/call with no Web_App running (R1.6)', async () => {
    const mcp = spawnMcp(bundle, { env: sampleEnv(await freshDataDir()) })

    mcp.send(initializeRequest(1, '2025-11-25'))
    const init = await mcp.waitFor(1)
    expect(init.result?.protocolVersion).toBe('2025-11-25')
    mcp.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    mcp.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    const list = await mcp.waitFor(2)
    const names = (list.result?.tools as { name: string }[]).map((tool) => tool.name)
    expect(names).toContain('get_workflow_guide')
    mcp.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_workflow_guide', arguments: {} } })
    const call = await mcp.waitFor(3)
    expect(call.result?.isError).toBeUndefined()
    expect(typeof (call.result?.structuredContent as { guide?: unknown }).guide).toBe('string')
    mcp.child.stdin.end()

    expect(await mcp.exited).toBe(0)
  }, 120_000)

  it('answers an initialize below the floor, then closes, when initialized arrives in the same write (R1.7)', async () => {
    const mcp = spawnMcp(bundle, { env: sampleEnv(await freshDataDir()) })

    // One write, so the server reads both messages from one chunk.
    mcp.child.stdin.write(
      `${JSON.stringify(initializeRequest(1, '2025-03-26'))}\n${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`,
    )

    expect(await mcp.exited).toBe(0)
    const init = mcp.lines().find((line) => line.id === 1)
    expect(init?.result?.protocolVersion).toBe('2025-11-25')
    expect(mcp.stderr()).toContain('asked for protocol revision 2025-03-26')
    expect(mcp.stderr()).toContain('shutting down (transport closed)')
  }, 120_000)

  it('exits 1 with the newer-version message when the database is too new (R1.5)', async () => {
    const dataDir = await freshDataDir()
    const db = openDatabase(path.join(dataDir, DATABASE_FILE_NAME))
    db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT, applied_at TEXT)')
    db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(9999, 'from the future', new Date().toISOString())
    db.close()

    const mcp = spawnMcp(bundle, { env: sampleEnv(dataDir) })

    expect(await mcp.exited).toBe(1)
    expect(mcp.stderr()).toContain('opendeploy-mcp: The database was created by a newer version of OpenDeployer (schema version 9999;')
    expect(mcp.stdout()).toBe('')
  }, 60_000)

  it('exits 1 naming the variable when the configuration is invalid', async () => {
    const mcp = spawnMcp(bundle, { env: { OPENDEPLOY_DATA_DIR: await freshDataDir(), OPENDEPLOY_ORG_SOURCE: 'prod' } })

    expect(await mcp.exited).toBe(1)
    expect(mcp.stderr()).toContain('opendeploy-mcp: invalid environment variable OPENDEPLOY_ORG_SOURCE.')
    expect(mcp.stderr()).toContain('must be "cli" or "sample"; got "prod".')
    expect(mcp.stdout()).toBe('')
  }, 60_000)
})
