/**
 * The shared Detail_Store end to end (org-metadata-cache task 10.2; R1.5,
 * R8.1, R8.2). Runs with `pnpm test:integration`, outside the default
 * `vitest run`.
 *
 * cli mode, with `test/fixtures/fake-sf-gateway.mjs` as `sf` logging every
 * call, and SQLite in a temporary Data_Directory. The "web app" is this
 * process calling the route handlers; the MCP server is a spawned
 * `opendeploy mcp` on the same Data_Directory.
 *
 * - Three Org_List consumers (the environment registry through
 *   `/api/environments`, the org lifecycle service through `/api/orgs`, and
 *   the data gateway through `/api/data/objects`) cause one `sf org list`.
 * - The MCP server returns the Org_List the web app stored, with the same
 *   Read_Time and no `sf org list`; a refresh in the MCP server is what the
 *   web app reads next; and a refresh started in both processes at once runs
 *   one `sf org list` (the cross-process lease).
 *
 * The tests share one Data_Directory and run in order.
 */
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import * as dataObjectsRoute from '@/app/api/data/objects/route'
import * as environmentsRoute from '@/app/api/environments/route'
import * as orgsRoute from '@/app/api/orgs/route'
import { resetConfigForTests } from '@/lib/config'
import { resetDataGatewayForTests } from '@/lib/data-migration'
import { resetDataMigrationServiceForTests } from '@/lib/data-migration/service'
import { setOrgGatewayForTests } from '@/lib/salesforce'
import { resetSfLocationForTests } from '@/lib/salesforce/cli-locate'
import { getStorage, resetStorageForTests } from '@/lib/storage'
import type { Environment } from '@/lib/storage/types'
import { buildTestBundle, initializeRequest, spawnMcp, type McpChild } from '@/test/mcp-bundle'
import { setOrgDetailServiceForTests } from './service'

const BASE_URL = 'http://127.0.0.1:3000'
const FAKE_SF = path.resolve(__dirname, '../../test/fixtures/fake-sf-gateway.mjs')
const ENV_KEYS = ['OPENDEPLOY_ORG_SOURCE', 'OPENDEPLOY_DATA_DIR', 'OPENDEPLOY_SF_PATH', 'FAKE_SF_SCENARIO', 'FAKE_SF_LOG'] as const
const TIMEOUT = 180_000
/** The describe-global call when the Org_List reports no `instanceApiVersion`. */
const DESCRIBE_GLOBAL = 'api request rest /services/data/v62.0/sobjects'
const savedEnv: Record<string, string | undefined> = {}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>
type Handler = (request: Request, context: { params: Promise<never> }) => Promise<Response>
type CallRecord = { argv: string[]; start: number; end: number }

let base: string
let dataDir: string
let logDir: string
let scenarioFile: string
let bundle: string
let mcp: McpChild | null = null
let dev: Environment
let prod: Environment

/* ------------------------------------------------------------ fake CLI */

async function writeScenario(orgListDelayMs = 0): Promise<void> {
  // The describe-global body is raw JSON with no `status`, so the exit code is set explicitly.
  const object = (name: string) => ({ name, label: name, custom: false, queryable: true, createable: true })
  await writeFile(
    scenarioFile,
    JSON.stringify({
      'org list': { fixture: 'org-list.json', delayMs: orgListDelayMs },
      [DESCRIBE_GLOBAL]: { json: { encoding: 'UTF-8', maxBatchSize: 200, sobjects: [object('Account'), object('Contact')] }, exitCode: 0 },
    }),
  )
}

async function calls(): Promise<CallRecord[]> {
  const names = await readdir(logDir)
  const records = await Promise.all(names.map(async (n) => JSON.parse(await readFile(path.join(logDir, n), 'utf8')) as CallRecord))
  return records.sort((a, b) => a.start - b.start)
}

/** `sf org list` itself, not `org list metadata` or `org list limits`. */
const isOrgList = (r: CallRecord) => r.argv[0] === 'org' && r.argv[1] === 'list' && (r.argv[2] === undefined || r.argv[2].startsWith('-'))
const orgListCalls = async () => (await calls()).filter(isOrgList).length

/* -------------------------------------------------------------- web app */

async function get(handler: unknown, url: string): Promise<{ status: number; body: Json }> {
  const response = await (handler as Handler)(new Request(`${BASE_URL}${url}`), { params: Promise.resolve({}) as Promise<never> })
  return { status: response.status, body: (await response.json()) as Json }
}

const webEnvironments = (refresh = false) => get(environmentsRoute.GET, `/api/environments${refresh ? '?refresh=1' : ''}`)
const webOrgs = () => get(orgsRoute.GET, '/api/orgs')
const webObjects = () => get(dataObjectsRoute.GET, `/api/data/objects?source=${dev.id}&target=${prod.id}`)

/* ----------------------------------------------------------- MCP server */

let nextId = 100
function startCall(name: string, args: Json): Promise<Json> {
  const id = nextId++
  mcp!.send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })
  return mcp!.waitFor(id, 60_000).then((response) => {
    const result = response.result as Json | undefined
    if (!result || result.isError) throw new Error(`${name} failed: ${JSON.stringify(response)}`)
    return result.structuredContent as Json
  })
}

/* ---------------------------------------------------------------- setup */

beforeAll(async () => {
  bundle = await buildTestBundle('org-details-shared')
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'od-org-details-')))
  dataDir = path.join(base, 'data')
  await mkdir(dataDir)
  logDir = path.join(base, 'sf-log')
  await mkdir(logDir)
  scenarioFile = path.join(base, 'scenario.json')
  await writeScenario()

  for (const key of ENV_KEYS) savedEnv[key] = process.env[key]
  process.env.OPENDEPLOY_ORG_SOURCE = 'cli'
  process.env.OPENDEPLOY_DATA_DIR = dataDir
  process.env.OPENDEPLOY_SF_PATH = FAKE_SF
  process.env.FAKE_SF_SCENARIO = scenarioFile
  process.env.FAKE_SF_LOG = logDir
  resetConfigForTests()
  resetSfLocationForTests()
  resetStorageForTests()
  setOrgGatewayForTests(null)
  resetDataGatewayForTests()
  resetDataMigrationServiceForTests()
  setOrgDetailServiceForTests()

  // SQLite in the Data_Directory, as the Server_Process uses it.
  const storage = getStorage()
  const newEnv = (label: string, username: string, alias: string, orgType: 'sandbox' | 'production') =>
    storage.environments.create({ label, username, alias, orgType, instanceUrl: null, mode: 'cli' })
  dev = await newEnv('DEV', 'dev@acme.example.sandbox', 'acme-dev', 'sandbox')
  prod = await newEnv('PROD', 'admin@acme.example', 'acme-prod', 'production')
  await storage.agentSettings.set({ enabled: true })
}, TIMEOUT)

afterAll(async () => {
  if (mcp && mcp.child.exitCode === null && mcp.child.signalCode === null) {
    mcp.child.stdin.end()
    const timer = setTimeout(() => mcp!.child.kill('SIGKILL'), 15_000)
    await mcp.exited
    clearTimeout(timer)
  }
  setOrgDetailServiceForTests()
  resetDataMigrationServiceForTests()
  resetDataGatewayForTests()
  setOrgGatewayForTests(null)
  resetStorageForTests()
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  resetConfigForTests()
  resetSfLocationForTests()
  await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
}, TIMEOUT)

/* ---------------------------------------------------------------- tests */

describe('one stored Org_List for the web app and the MCP server', () => {
  let storedReadAt = ''

  it('serves three Org_List consumers with one `sf org list` (R8.1, R8.2)', async () => {
    const [environments, orgs, objects] = await Promise.all([webEnvironments(), webOrgs(), webObjects()])
    expect(environments).toMatchObject({ status: 200 })
    expect(orgs).toMatchObject({ status: 200 })
    expect(objects.status, JSON.stringify(objects.body)).toBe(200)
    expect(objects.body.objects.map((o: Json) => o.name)).toEqual(expect.arrayContaining(['Account', 'Contact']))
    expect(await orgListCalls()).toBe(1)

    // Later reads by each consumer use the Stored_Copy.
    const again = [await webEnvironments(), await webOrgs(), await webObjects()]
    expect(again.map((r) => r.status)).toEqual([200, 200, 200])
    expect(await orgListCalls()).toBe(1)

    storedReadAt = environments.body.detail.readAt
    expect(typeof storedReadAt).toBe('string')
    expect(orgs.body.detail.readAt).toBe(storedReadAt)
    expect(again[0].body.detail).toMatchObject({ readAt: storedReadAt, stale: false })
    expect(again[1].body.detail.readAt).toBe(storedReadAt)
  }, TIMEOUT)

  it('returns the Org_List the web app stored from the MCP server, without `sf org list` (R1.5)', async () => {
    mcp = spawnMcp(bundle, {
      env: { OPENDEPLOY_DATA_DIR: dataDir, OPENDEPLOY_ORG_SOURCE: 'cli', OPENDEPLOY_SF_PATH: FAKE_SF },
    })
    mcp.send(initializeRequest(1))
    await mcp.waitFor(1, 120_000)
    mcp.send({ jsonrpc: '2.0', method: 'notifications/initialized' })

    const listed = await startCall('list_environments', {})
    expect(listed).toMatchObject({ readAt: storedReadAt, stale: false })
    expect(await orgListCalls()).toBe(1)
  }, TIMEOUT)

  it('shows the web app the Org_List an MCP refresh read (R1.5, R8.2)', async () => {
    const refreshed = await startCall('list_environments', { refresh: true })
    expect(await orgListCalls()).toBe(2)
    expect(Date.parse(refreshed.readAt)).toBeGreaterThan(Date.parse(storedReadAt))

    const web = await webEnvironments()
    expect(web.status).toBe(200)
    expect(web.body.detail).toMatchObject({ readAt: refreshed.readAt, stale: false })
    expect(await orgListCalls()).toBe(2)
    storedReadAt = refreshed.readAt
  }, TIMEOUT)

  it('runs one `sf org list` when both processes refresh at once (R1.5)', async () => {
    await writeScenario(3_000)
    try {
      const fromMcp = startCall('list_environments', { refresh: true })
      const fromWeb = webEnvironments(true)
      const [mcpResult, webResult] = await Promise.all([fromMcp, fromWeb])
      expect(webResult.status).toBe(200)
      expect(await orgListCalls()).toBe(3)
      expect(webResult.body.detail.readAt).toBe(mcpResult.readAt)
      expect(Date.parse(mcpResult.readAt)).toBeGreaterThan(Date.parse(storedReadAt))
    } finally {
      await writeScenario()
    }
  }, TIMEOUT)
})
