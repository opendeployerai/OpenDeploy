// Smoke test for `runStart` with real processes: a stand-in `server.js` is
// run by the real ServerSupervisor with the real port helpers.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { getFreePort } from '../lib/desktop/ports'
import { nodeStartDeps, resolveServerJsFrom, runStart, type StartSignal } from './start'

const FAKE_SERVER = `
const http = require('node:http')
http
  .createServer((req, res) => {
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ smoke: process.env.OPENDEPLOY_SMOKE ?? null, cwd: process.cwd() }))
  })
  .listen(Number(process.env.PORT), process.env.HOSTNAME)
`

const FAILING_SERVER = `
process.stderr.write('boom: cannot start\\n')
process.exit(3)
`

let dir: string

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'opendeploy-start-'))
  writeFileSync(path.join(dir, 'server.js'), FAKE_SERVER)
  writeFileSync(path.join(dir, 'failing.js'), FAILING_SERVER)
})

afterAll(() => rmSync(dir, { recursive: true, force: true }))

function harness(serverJs: string) {
  const out: string[] = []
  const err: string[] = []
  const opened: string[] = []
  let signal: ((s: StartSignal) => void) | null = null
  const deps = nodeStartDeps({
    resolveServerJs: () => serverJs,
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    openBrowser: (url) => opened.push(url),
    onSignal: (handler) => {
      signal = handler
      return () => {
        signal = null
      }
    },
    env: { ...process.env, OPENDEPLOY_SMOKE: 'kept' },
  })
  return { deps, out, err, opened, sendSignal: (s: StartSignal) => signal?.(s) }
}

async function until(check: () => boolean, ms = 20_000): Promise<void> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 50))
  }
}

describe('runStart (smoke)', () => {
  it('starts the server, prints and opens the origin, passes OPENDEPLOY_*, and exits 0 on Ctrl+C', async () => {
    const port = await getFreePort()
    const h = harness(path.join(dir, 'server.js'))
    const run = runStart({ port, open: true, explicitPort: true }, h.deps)

    const origin = `http://127.0.0.1:${port}`
    await until(() => h.out.some((line) => line.includes(origin)))
    expect(h.opened).toEqual([origin])
    const body = (await (await fetch(`${origin}/`)).json()) as { smoke: string; cwd: string }
    expect(body.smoke).toBe('kept')
    expect(path.resolve(body.cwd)).toBe(path.resolve(dir))

    h.sendSignal('SIGINT')
    await expect(run).resolves.toBe(0)
  }, 30_000)

  it('exits 1 with the server error output when the server exits during startup', async () => {
    const h = harness(path.join(dir, 'failing.js'))
    const code = await runStart({ port: await getFreePort(), open: false, explicitPort: true }, h.deps)
    expect(code).toBe(1)
    expect(h.err.join('\n')).toContain('boom: cannot start')
    expect(h.out).toEqual([])
  }, 30_000)

  it('exits 1 naming the port and --port when an explicit port is in use', async () => {
    const blocker: Server = createServer()
    await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', () => r()))
    const port = (blocker.address() as { port: number }).port
    try {
      const h = harness(path.join(dir, 'server.js'))
      const code = await runStart({ port, open: false, explicitPort: true }, h.deps)
      expect(code).toBe(1)
      expect(h.err.join('\n')).toContain(String(port))
      expect(h.err.join('\n')).toContain('--port')
    } finally {
      await new Promise((r) => blocker.close(r))
    }
  })

  it('exits 1 without starting when server.js cannot be found or Node.js is too old', async () => {
    const missing = harness('unused')
    missing.deps.resolveServerJs = () => null
    expect(await runStart({ port: 3000, open: false, explicitPort: false }, missing.deps)).toBe(1)
    expect(missing.err.join('\n')).toContain('server.js')

    const old = harness(path.join(dir, 'server.js'))
    old.deps.nodeVersion = 'v22.0.0'
    expect(await runStart({ port: 3000, open: false, explicitPort: false }, old.deps)).toBe(1)
    expect(old.err.join('\n')).toContain('22.0.0')
  })

  it('resolves server.js two folders above the bundled CLI', () => {
    const cli = path.join(dir, 'dist', 'cli', 'opendeploy.mjs')
    const url = pathToFileURL(cli).href
    expect(resolveServerJsFrom(url, (p) => p === path.join(dir, 'server.js'))).toBe(path.join(dir, 'server.js'))
    expect(resolveServerJsFrom(url, () => false)).toBeNull()
  })
})
