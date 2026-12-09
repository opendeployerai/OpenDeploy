// Smoke check of the built `opendeploy mcp` (R1.2, R1.3, R1.10): the bundle
// answers `initialize` and `tools/list` on stdout with JSON-RPC only, and exits
// 0 when stdin closes. The full spawn tests are in cli/mcp-stdio.spawn.test.ts.

import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildTestBundle, initializeRequest, spawnMcp } from '../test/mcp-bundle'

let bundle: string
let dataDir: string

beforeAll(async () => {
  bundle = await buildTestBundle('smoke')
  dataDir = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-mcp-smoke-'))
}, 120_000)

afterAll(async () => {
  await rm(dataDir, { recursive: true, force: true })
})

describe('opendeploy mcp (built bundle)', () => {
  it('writes only JSON-RPC to stdout, serves tools/list, and exits 0 on stdin close', async () => {
    const mcp = spawnMcp(bundle, { env: { OPENDEPLOY_DATA_DIR: dataDir, OPENDEPLOY_ORG_SOURCE: 'sample' } })

    mcp.send(initializeRequest(1))
    await mcp.waitFor(1)
    mcp.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    mcp.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    const list = await mcp.waitFor(2)
    mcp.child.stdin.end()

    expect(await mcp.exited).toBe(0)
    expect(mcp.lines().every((r) => r.jsonrpc === '2.0')).toBe(true)
    expect(list.result?.tools?.length).toBeGreaterThan(0)
    expect(mcp.stderr()).toContain('shutting down (stdin closed)')
  }, 90_000)
})
