// Smoke check of org history tracking in the built `opendeploy mcp`, sample mode
// (pipeline-project-ux-and-org-tracking R9.6, R14.2, R14.3, R15.3):
//
// 1. A first start seeds the sample Environments and lists the tools: the
//    catalog has `get_tracking_status` and no tool that changes tracking.
// 2. Tracking is turned on for Dev in the Local_Database (migration 5 tables),
//    as the Local_User would in the Web_App.
// 3. A second start runs the TrackerScheduler (registered in mcp/background.ts)
//    as the Monitor_Lease owner. Its first Sync commits to
//    `<dataDir>/org-history-sample`, and `get_tracking_status` reports it.
// 4. The History_Repository has no Remote, and no `sf` process was started:
//    a fake `sf` first on PATH and in OPENDEPLOY_SF_PATH records every call.
//
// The unit-level checks are in lib/org-history/repo.test.ts and
// lib/org-history/sample-tracker.test.ts.

import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createHistoryRepository, orgHistoryBaseDir } from '@/lib/org-history/repo'
import { DATABASE_FILE_NAME } from '@/lib/storage'
import { SqliteStorage } from '@/lib/storage/sqlite'
import { buildTestBundle, initializeRequest, spawnMcp, type McpChild } from '../test/mcp-bundle'

const root = path.resolve(__dirname, '..')
const TIMEOUT = 240_000
const SYNC_WAIT_MS = 180_000
const SF_MARKER = 'sf-called.txt'
const GIT_ENV_KEYS = ['HOME', 'USERPROFILE', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'] as const

let bundle: string
let base: string
let dataDir: string
let fakeSfDir: string
let childEnv: Record<string, string>
const savedEnv: Record<string, string | undefined> = {}
const children = new Set<McpChild>()

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>

/** The PATH variable's own name (`Path` on Windows). */
function pathKey(): string {
  return Object.keys(process.env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH'
}

/** A fake `sf` that appends its arguments to SF_MARKER next to itself and fails. */
async function writeFakeSf(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true })
  const cmd = path.join(dir, 'sf.cmd')
  await writeFile(cmd, `@echo off\r\necho sf %* >> "%~dp0${SF_MARKER}"\r\nexit /b 1\r\n`)
  const sh = path.join(dir, 'sf')
  await writeFile(sh, `#!/bin/sh\necho "sf $*" >> "$(dirname "$0")/${SF_MARKER}"\nexit 1\n`)
  await chmod(sh, 0o755)
  return process.platform === 'win32' ? cmd : sh
}

function start(): McpChild {
  const mcp = spawnMcp(bundle, { env: childEnv })
  children.add(mcp)
  void mcp.exited.then(() => children.delete(mcp))
  return mcp
}

/** Closes stdin and waits for the exit; kills the child when it does not exit in time. */
async function stop(mcp: McpChild, graceMs = 30_000): Promise<number | null> {
  if (mcp.child.exitCode === null && mcp.child.signalCode === null) mcp.child.stdin.end()
  const timeout = new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), graceMs).unref())
  const result = await Promise.race([mcp.exited, timeout])
  if (result !== 'timeout') return result
  mcp.child.kill()
  return mcp.exited
}

async function handshake(mcp: McpChild): Promise<void> {
  mcp.send(initializeRequest(1))
  await mcp.waitFor(1, 90_000)
  mcp.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
}

let nextId = 100
async function callTool(mcp: McpChild, name: string, args: Json): Promise<Json> {
  const id = ++nextId
  mcp.send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })
  const response = await mcp.waitFor(id, 60_000)
  expect(response.error, JSON.stringify(response.error)).toBeUndefined()
  return response.result as Json
}

/** Deletes `dir`, retrying while Windows still holds files open (EBUSY, EPERM). Never throws. */
async function removeDir(dir: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
      return
    } catch (error) {
      if (attempt >= 5) {
        console.warn(`[org-tracking smoke] could not remove ${dir}: ${(error as Error).message}`)
        return
      }
      await new Promise((resolve) => setTimeout(resolve, 1_000 * attempt))
    }
  }
}

beforeAll(async () => {
  bundle = await buildTestBundle('org-tracking-smoke')
  base = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-tracking-smoke-'))
  dataDir = path.join(base, 'data')
  fakeSfDir = path.join(base, 'fake-sf')
  const fakeSf = await writeFakeSf(fakeSfDir)

  // Git in both processes uses an empty global config and no system config.
  const home = path.join(base, 'home')
  await mkdir(home)
  const globalConfig = path.join(home, '.gitconfig')
  await writeFile(globalConfig, '')
  const gitEnv: Record<(typeof GIT_ENV_KEYS)[number], string> = {
    HOME: home,
    USERPROFILE: home,
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_CONFIG_NOSYSTEM: '1',
  }
  for (const key of GIT_ENV_KEYS) {
    savedEnv[key] = process.env[key]
    process.env[key] = gitEnv[key]
  }

  const key = pathKey()
  childEnv = {
    ...gitEnv,
    [key]: `${fakeSfDir}${path.delimiter}${process.env[key] ?? ''}`,
    OPENDEPLOY_DATA_DIR: dataDir,
    OPENDEPLOY_ORG_SOURCE: 'sample',
    OPENDEPLOY_SF_PATH: fakeSf,
  }
}, 180_000)

afterAll(async () => {
  await Promise.all([...children].map((mcp) => stop(mcp, 10_000)))
  for (const key of GIT_ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  if (base) await removeDir(base)
}, 120_000)

describe('org history tracking in sample mode (built bundle)', () => {
  it(
    'syncs on the scheduler with no Remote and no sf process, and exposes only a read tool',
    async () => {
      // 1. First start: seeds the sample Environments; the catalog (R14.2, R14.3).
      const first = start()
      await handshake(first)
      first.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
      const list = await first.waitFor(2, 60_000)
      expect(await stop(first)).toBe(0)

      const tools = (list.result?.tools ?? []) as { name: string; annotations?: Json }[]
      const names = tools.map((t) => t.name)
      const snapshot = JSON.parse(await readFile(path.join(root, 'mcp', 'catalog.snapshot.json'), 'utf8')) as { tools: string[] }
      expect(names).toEqual(snapshot.tools)
      expect(names).toContain('get_tracking_status')
      const trackingTools = tools.filter((t) => /track|history|sync/i.test(t.name))
      expect(trackingTools.map((t) => t.name)).toEqual(['get_tracking_status'])
      expect(trackingTools[0].annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false })

      // 2. Turn tracking on for Dev, and let the agent read it.
      const storage = new SqliteStorage({ path: path.join(dataDir, DATABASE_FILE_NAME) })
      let envId: string
      try {
        const dev = (await storage.environments.list()).find((env) => env.mode === 'sample' && env.label === 'Dev')
        expect(dev, 'the sample Dev Environment was seeded').toBeDefined()
        envId = dev!.id
        await storage.agentSettings.set({ enabled: true })
        await storage.accessLevels.set('environment', envId, 'full-with-approval')
        await storage.trackingSettings.save({
          envId,
          enabled: true,
          intervalMinutes: 5,
          selection: { all: false, types: ['ApexClass', 'ApexTrigger'], components: [] },
        })
      } finally {
        storage.close()
      }

      // 3. Second start: the scheduler's first run starts the initial Sync (R9.3, R10.1).
      const second = start()
      await handshake(second)
      const deadline = Date.now() + SYNC_WAIT_MS
      let status: Json = {}
      for (;;) {
        const result = await callTool(second, 'get_tracking_status', { environment: 'Dev' })
        expect(result.isError, JSON.stringify(result.structuredContent)).toBeFalsy()
        status = result.structuredContent as Json
        if (status.lastSync !== null) break
        if (Date.now() > deadline) throw new Error(`no Sync finished; stderr: ${second.stderr()}`)
        await new Promise((resolve) => setTimeout(resolve, 1_000))
      }
      expect(await stop(second)).toBe(0)

      expect(status, second.stderr()).toMatchObject({ environment: 'Dev', enabled: true, lastSync: { status: 'succeeded' } })
      expect(status.trackedComponentCount).toBeGreaterThan(0)

      // 4. The History_Repository has a commit and no Remote (R9.6).
      const repo = createHistoryRepository({ baseDir: orgHistoryBaseDir(dataDir, 'sample') })
      expect((await repo.log(envId)).length).toBeGreaterThan(0)
      expect(await repo.remotes()).toEqual([])
      const gitConfig = await readFile(path.join(repo.repoDir, '.git', 'config'), 'utf8')
      expect(gitConfig).not.toMatch(/\[remote\b/)
      // Sample mode writes only the sample repository.
      expect(existsSync(orgHistoryBaseDir(dataDir, 'cli'))).toBe(false)

      // No sf process was started (R15.3).
      const marker = path.join(fakeSfDir, SF_MARKER)
      expect(existsSync(marker) ? await readFile(marker, 'utf8') : '').toBe('')
    },
    TIMEOUT,
  )
})
