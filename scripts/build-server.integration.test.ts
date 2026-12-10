// The assembled Server_Bundle (`dist/server/server.js`) honors PORT and
// HOSTNAME and runs instrumentation.ts on start (task 2.4; R1.5, R1.6).
// Runs with `pnpm test:integration`, outside the default `vitest run`.
//
// Needs `pnpm build:server` first; when `dist/server/server.js` is missing the
// test is skipped with the reason. The server runs in sample mode with a temp
// Data_Directory, HOME, and cwd, so the database it creates can only come from
// the startup steps (configuration, Data_Directory, migrations).

import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DATABASE_FILE_NAME } from '@/lib/storage'
import { appliedVersions, openDatabase } from '@/lib/storage/sqlite/migrate'
import { MIGRATIONS } from '@/lib/storage/sqlite/migrations'

const ROOT = path.resolve(__dirname, '..')
const SERVER_ENTRY = path.join(ROOT, 'dist', 'server', 'server.js')
const READY_TIMEOUT_MS = 60_000

let skipReason: string | null = null
let server: ChildProcess | null = null
let serverLog = ''
let tempRoot = ''
let dataDir = ''
let port = 0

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

/** Resolves with the listen error code, or null when the address was free. */
function tryListen(host: string, p: number): Promise<string | null> {
  return new Promise((resolve) => {
    const probe = net.createServer()
    probe.once('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? 'error'))
    probe.listen(p, host, () => probe.close(() => resolve(null)))
  })
}

/**
 * The parent env without anything that would steer the server's address or
 * Next.js mode, so only the values this test sets apply.
 */
function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of Object.keys(env)) {
    if (/^(PORT|HOSTNAME|HOST|NODE_ENV|NEXT_.*|__NEXT_.*|OPENDEPLOY_.*|VITEST.*|TEST)$/i.test(key)) delete env[key]
  }
  return env
}

function killServer(): Promise<void> {
  const child = server
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
  if (process.platform === 'win32' && child.pid) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
  else child.kill('SIGTERM')
  const timer = setTimeout(() => child.kill('SIGKILL'), 10_000)
  return exited.finally(() => clearTimeout(timer))
}

async function waitReady(): Promise<number> {
  const deadline = Date.now() + READY_TIMEOUT_MS
  for (;;) {
    if (server?.exitCode !== null) throw new Error(`server exited with code ${server?.exitCode}\n${serverLog.slice(-3000)}`)
    const status = await fetch(`http://127.0.0.1:${port}/`, { redirect: 'manual' })
      .then((response) => response.status)
      .catch(() => null)
    if (status !== null && status < 500) return status
    if (Date.now() > deadline) throw new Error(`server not ready after ${READY_TIMEOUT_MS} ms (last status ${status})\n${serverLog.slice(-3000)}`)
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
}

beforeAll(async () => {
  if (!existsSync(SERVER_ENTRY)) {
    skipReason = `no ${path.relative(ROOT, SERVER_ENTRY)}; run \`pnpm build:server\` first`
    return
  }

  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-server-bundle-'))
  const home = path.join(tempRoot, 'home')
  const cwd = path.join(tempRoot, 'cwd')
  dataDir = path.join(tempRoot, 'data')
  await mkdir(home)
  await mkdir(cwd)
  const gitConfig = path.join(home, '.gitconfig')
  await writeFile(gitConfig, '[core]\n\tautocrlf = false\n')

  port = await freePort()
  server = spawn(process.execPath, [SERVER_ENTRY], {
    cwd,
    env: {
      ...cleanEnv(),
      NODE_ENV: 'production',
      NEXT_TELEMETRY_DISABLED: '1',
      PORT: String(port),
      HOSTNAME: '127.0.0.1',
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
}, 30_000)

afterAll(async () => {
  await killServer()
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
}, 60_000)

describe('assembled Server_Bundle', () => {
  it('reads its address from PORT and HOSTNAME in the entry', (ctx) => {
    if (skipReason) {
      process.stderr.write(`skipping the Server_Bundle test: ${skipReason}\n`)
      ctx.skip(skipReason)
      return
    }
    const entry = readFileSync(SERVER_ENTRY, 'utf8')
    expect(entry).toMatch(/process\.env\.PORT/)
    expect(entry).toMatch(/process\.env\.HOSTNAME/)
  })

  it('listens on PORT/HOSTNAME and runs instrumentation (database and migrations)', async (ctx) => {
    if (skipReason) {
      process.stderr.write(`skipping the Server_Bundle test: ${skipReason}\n`)
      ctx.skip(skipReason)
      return
    }

    const status = await waitReady()
    expect(status).toBeLessThan(500)

    // The server holds 127.0.0.1:PORT (R1.5).
    expect(await tryListen('127.0.0.1', port)).toBe('EADDRINUSE')

    // Instrumentation created the database in the Data_Directory and applied
    // every migration (R1.6).
    const dbPath = path.join(dataDir, DATABASE_FILE_NAME)
    expect(existsSync(dbPath)).toBe(true)
    const db = openDatabase(dbPath)
    try {
      expect(appliedVersions(db)).toEqual(MIGRATIONS.map((m) => m.version))
    } finally {
      db.close()
    }
  }, 120_000)
})
