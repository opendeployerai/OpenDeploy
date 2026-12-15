import fs from 'node:fs'
import { createServer, type Server } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { getFreePort } from '../lib/desktop/ports'
import { createServerSupervisor, initialSupervisorState, nodeSupervisorDeps } from '../lib/desktop/supervisor'
import {
  chooseServerPort,
  createServerLifecycle,
  describeFailure,
  nodePortApi,
  type PortApi,
  type ServerLifecycle,
} from './server-lifecycle'

// A stand-in Server_Bundle entry: serves HTTP on HOSTNAME:PORT like the
// standalone server, prints one env value, and exits when the IPC channel to
// the shell closes, like the desktop entry's parent watch.
const ENTRY = `
const http = require('node:http')
console.log('marker=' + process.env.OPENDEPLOY_TEST_MARKER + ' host=' + process.env.HOSTNAME)
http.createServer((req, res) => res.end('ok')).listen(Number(process.env.PORT), process.env.HOSTNAME)
process.on('disconnect', () => process.exit(0))
`

let dir: string
let entry: string
const occupied: Server[] = []
const lifecycles: ServerLifecycle[] = []

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'od-lifecycle-'))
  entry = path.join(dir, 'entry.cjs')
  fs.writeFileSync(entry, ENTRY)
  return () => fs.rmSync(dir, { recursive: true, force: true })
})

afterEach(async () => {
  await Promise.all(lifecycles.splice(0).map((l) => l.stop()))
  await Promise.all(occupied.splice(0).map((s) => new Promise((resolve) => s.close(resolve))))
})

async function occupy(): Promise<number> {
  // Readiness probes may connect to this port; `close` waits for those sockets,
  // so they are destroyed right away.
  const server = createServer((socket) => socket.destroy())
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  occupied.push(server)
  return (server.address() as { port: number }).port
}

function lifecycle(preferredPort: number, ports: PortApi = nodePortApi, output: string[] = []): ServerLifecycle {
  const l = createServerLifecycle({
    supervisor: createServerSupervisor(nodeSupervisorDeps()),
    nodePath: process.execPath,
    serverEntry: entry,
    serverDir: dir,
    env: { ...process.env, OPENDEPLOY_TEST_MARKER: 'kept', PORT: '1', HOSTNAME: 'example.com' },
    ports,
    preferredPort,
    onOutput: (_stream, chunk) => output.push(chunk),
  })
  lifecycles.push(l)
  return l
}

describe('chooseServerPort', () => {
  it('uses the preferred port when it is free', async () => {
    const free = await getFreePort()
    expect(await chooseServerPort(nodePortApi, free)).toBe(free)
  })

  it('uses an OS-chosen free port when the preferred port is in use', async () => {
    const taken = await occupy()
    const port = await chooseServerPort(nodePortApi, taken)
    expect(port).not.toBe(taken)
    expect(port).toBeGreaterThan(0)
  })
})

describe('createServerLifecycle', () => {
  it('starts the server on 127.0.0.1 at the preferred port with the shell env, then stops it', async () => {
    const preferred = await getFreePort()
    const output: string[] = []
    const l = lifecycle(preferred, nodePortApi, output)
    const outcome = await l.start()
    expect(outcome).toMatchObject({ ok: true, origin: `http://127.0.0.1:${preferred}` })
    expect(l.origin()).toBe(`http://127.0.0.1:${preferred}`)
    expect(output.join('')).toContain('marker=kept host=127.0.0.1')

    const pid = l.getState().pid!
    const final = await l.stop()
    expect(final.phase).toBe('stopped')
    expect(l.origin()).toBeNull()
    expect(() => process.kill(pid, 0)).toThrow()
  })

  it('retries on an OS-chosen port when the port is taken between the check and listen', async () => {
    const taken = await occupy()
    const racy: PortApi = { isPortFree: async () => true, getFreePort: nodePortApi.getFreePort }
    const outcome = await lifecycle(taken, racy).start()
    expect(outcome.ok).toBe(true)
    if (outcome.ok) expect(outcome.origin).not.toBe(`http://127.0.0.1:${taken}`)
  })

  it('reports an exit while Ready to the unexpected-exit listeners', async () => {
    const l = lifecycle(await getFreePort())
    const outcome = await l.start()
    expect(outcome.ok).toBe(true)
    const reported = new Promise<string | null>((resolve) => l.onUnexpectedExit((s) => resolve(s.failure)))
    process.kill(l.getState().pid!)
    expect(await reported).toBe('unexpected-exit')
  })
})

describe('describeFailure', () => {
  it('explains each failure', () => {
    const base = initialSupervisorState()
    expect(describeFailure({ ...base, phase: 'failed', failure: 'timeout' })).toMatch(/within 120 seconds/)
    expect(describeFailure({ ...base, phase: 'failed', failure: 'startup-exit', exitCode: 1 })).toBe(
      'The OpenDeployer server stopped while starting (exit code 1).',
    )
    expect(describeFailure({ ...base, phase: 'failed', failure: 'unexpected-exit' })).toBe(
      'The OpenDeployer server stopped unexpectedly.',
    )
  })
})
