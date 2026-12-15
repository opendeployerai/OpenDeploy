// Unit tests for `runStart` with fully fake dependencies (R3.1, R3.4-R3.8,
// R3.10, R3.11). The fake supervisor drives the real lifecycle reducer from
// `supervisor-state.ts`, so phase transitions match the real adapter; tests
// push events into it instead of running a server.

import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { tailLines } from '../lib/desktop/log-tail'
import { isPortInUseOutput } from '../lib/desktop/ports'
import {
  initialSupervisorState,
  isTerminal,
  reduce,
  type ServerSupervisor,
  type StartOptions as SupervisorStartOptions,
  type StateListener,
  type SupervisorEvent,
  type SupervisorSnapshot,
} from '../lib/desktop/supervisor'
import { openInDefaultBrowser, runStart, type RunStartOptions, type StartDeps, type StartSignal } from './start'

const SERVER_JS = path.resolve('/bundle/server.js')
const EXEC_PATH = path.resolve('/node/bin/node')

class FakeSupervisor implements ServerSupervisor {
  state: SupervisorSnapshot = initialSupervisorState()
  startCalls: SupervisorStartOptions[] = []
  stopCalls = 0
  stderrText = ''
  stdoutText = ''
  private listeners = new Set<StateListener>()
  private waiters: Array<{ done: (s: SupervisorSnapshot) => boolean; resolve: (s: SupervisorSnapshot) => void }> = []
  private startedResolve!: () => void
  /** Resolves once `start()` has been called. */
  readonly started = new Promise<void>((resolve) => (this.startedResolve = resolve))

  emit(event: SupervisorEvent): void {
    const next = reduce(this.state, event)
    if (next === this.state) return
    this.state = next
    for (const l of [...this.listeners]) l(next)
    this.waiters = this.waiters.filter((w) => {
      if (!w.done(next)) return true
      w.resolve(next)
      return false
    })
  }

  private waitFor(done: (s: SupervisorSnapshot) => boolean): Promise<SupervisorSnapshot> {
    if (done(this.state)) return Promise.resolve(this.state)
    return new Promise((resolve) => this.waiters.push({ done, resolve }))
  }

  start(options: SupervisorStartOptions): Promise<SupervisorSnapshot> {
    this.startCalls.push(options)
    const result = this.waitFor((s) => s.phase === 'ready' || isTerminal(s))
    this.emit({ kind: 'spawned', pid: 4242 })
    this.startedResolve()
    return result
  }

  stop(): Promise<SupervisorSnapshot> {
    this.stopCalls++
    const result = this.waitFor(isTerminal)
    this.emit({ kind: 'stop' })
    return result
  }

  getState = () => this.state
  subscribe(listener: StateListener) {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  onOutput() {
    return () => undefined
  }
  recentOutput(stream: 'stdout' | 'stderr' = 'stderr', lines = 50) {
    return tailLines(stream === 'stderr' ? this.stderrText : this.stdoutText, lines)
  }
  portInUse() {
    return isPortInUseOutput(this.stderrText)
  }
}

interface Harness {
  deps: StartDeps
  supervisor: FakeSupervisor
  out: string[]
  err: string[]
  opened: string[]
  portChecks: number[]
  freePortCalls: number
  signal(s: StartSignal): void
  signalSubscribed: () => boolean
}

function harness(overrides: Partial<StartDeps> & { busyPorts?: number[]; freePort?: number } = {}): Harness {
  const supervisor = new FakeSupervisor()
  const { busyPorts, freePort, ...rest } = overrides
  const busy = new Set(busyPorts ?? [])
  let handler: ((s: StartSignal) => void) | null = null
  const h: Harness = {
    supervisor,
    out: [],
    err: [],
    opened: [],
    portChecks: [],
    freePortCalls: 0,
    signal: (s) => handler?.(s),
    signalSubscribed: () => handler !== null,
    deps: undefined as unknown as StartDeps,
  }
  h.deps = {
    supervisor,
    isPortFree: async (port) => {
      h.portChecks.push(port)
      return !busy.has(port)
    },
    getFreePort: async () => {
      h.freePortCalls++
      return freePort ?? 51234
    },
    openBrowser: (url) => {
      h.opened.push(url)
    },
    stdout: (t) => h.out.push(t),
    stderr: (t) => h.err.push(t),
    onSignal: (fn) => {
      handler = fn
      return () => {
        handler = null
      }
    },
    nodeVersion: 'v24.15.0',
    resolveServerJs: () => SERVER_JS,
    execPath: EXEC_PATH,
    env: { OPENDEPLOY_DATA_DIR: '/data', OPENDEPLOY_MODE: 'sample', PATH: '/usr/bin', PORT: '9999', HOSTNAME: 'example' },
    ...rest,
  }
  return h
}

const defaults: RunStartOptions = { port: 3000, open: true, explicitPort: false }

/** Lets pending microtasks (port checks, awaits inside runStart) run. */
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))

describe('runStart preconditions', () => {
  it('exits 1 naming both versions when Node.js is too old, before anything else runs', async () => {
    const h = harness({ nodeVersion: 'v22.3.0' })
    let resolved = false
    h.deps.resolveServerJs = () => {
      resolved = true
      return SERVER_JS
    }
    expect(await runStart(defaults, h.deps)).toBe(1)
    expect(h.err.join('\n')).toContain('24.15.0')
    expect(h.err.join('\n')).toContain('22.3.0')
    expect(resolved).toBe(false)
    expect(h.portChecks).toEqual([])
    expect(h.supervisor.startCalls).toEqual([])
  })

  it('exits 1 when server.js cannot be found', async () => {
    const h = harness({ resolveServerJs: () => null })
    expect(await runStart(defaults, h.deps)).toBe(1)
    expect(h.err.join('\n')).toMatch(/server\.js/)
    expect(h.portChecks).toEqual([])
    expect(h.supervisor.startCalls).toEqual([])
  })
})

describe('runStart port selection', () => {
  it('uses the Preferred_Port 3000 when it is free (R3.1)', async () => {
    const h = harness()
    const run = runStart(defaults, h.deps)
    await h.supervisor.started
    expect(h.supervisor.startCalls[0]!.port).toBe(3000)
    expect(h.supervisor.startCalls[0]!.origin).toBe('http://127.0.0.1:3000')
    expect(h.freePortCalls).toBe(0)
    h.supervisor.emit({ kind: 'exit', code: 1, requested: false })
    await run
  })

  it('falls back to an OS-chosen port when 3000 is busy and says so', async () => {
    const h = harness({ busyPorts: [3000], freePort: 50111 })
    const run = runStart(defaults, h.deps)
    await h.supervisor.started
    expect(h.freePortCalls).toBe(1)
    expect(h.supervisor.startCalls[0]!.port).toBe(50111)
    expect(h.supervisor.startCalls[0]!.env.PORT).toBe('50111')
    expect(h.err.join('\n')).toMatch(/port 3000 is in use; using port 50111/)
    h.supervisor.emit({ kind: 'ready', origin: 'http://127.0.0.1:50111' })
    await tick()
    expect(h.out.join('\n')).toContain('http://127.0.0.1:50111')
    h.signal('SIGINT')
    h.supervisor.emit({ kind: 'exit', code: 0, requested: true })
    expect(await run).toBe(0)
  })

  it('exits 1 naming an explicit busy port and suggesting --port, without spawning (R3.7)', async () => {
    const h = harness({ busyPorts: [4000] })
    expect(await runStart({ port: 4000, open: true, explicitPort: true }, h.deps)).toBe(1)
    const msg = h.err.join('\n')
    expect(msg).toContain('4000')
    expect(msg).toContain('--port')
    expect(h.freePortCalls).toBe(0)
    expect(h.supervisor.startCalls).toEqual([])
  })

  it('uses an explicit free port (R3.2)', async () => {
    const h = harness()
    const run = runStart({ port: 4100, open: false, explicitPort: true }, h.deps)
    await h.supervisor.started
    expect(h.portChecks).toEqual([4100])
    expect(h.supervisor.startCalls[0]!.origin).toBe('http://127.0.0.1:4100')
    h.supervisor.emit({ kind: 'exit', code: 1, requested: false })
    await run
  })
})

describe('runStart spawn request', () => {
  it('runs server.js with the Node executable, from its directory, with the child env (R3.11)', async () => {
    const h = harness()
    const run = runStart(defaults, h.deps)
    await h.supervisor.started
    const call = h.supervisor.startCalls[0]!
    expect(call.command).toBe(EXEC_PATH)
    expect(call.args).toEqual([SERVER_JS])
    expect(call.cwd).toBe(path.dirname(SERVER_JS))
    expect(call.env).toEqual({
      OPENDEPLOY_DATA_DIR: '/data',
      OPENDEPLOY_MODE: 'sample',
      PATH: '/usr/bin',
      HOSTNAME: '127.0.0.1',
      PORT: '3000',
    })
    h.supervisor.emit({ kind: 'exit', code: 1, requested: false })
    await run
  })
})

describe('runStart when Ready', () => {
  it('prints the Server_Origin and opens it (R3.4, R3.5)', async () => {
    const h = harness()
    const run = runStart(defaults, h.deps)
    await h.supervisor.started
    h.supervisor.emit({ kind: 'ready', origin: 'http://127.0.0.1:3000' })
    await tick()
    expect(h.out.join('\n')).toContain('OpenDeployer is running at http://127.0.0.1:3000')
    expect(h.opened).toEqual(['http://127.0.0.1:3000'])
    h.signal('SIGTERM')
    h.supervisor.emit({ kind: 'exit', code: 0, requested: true })
    expect(await run).toBe(0)
  })

  it('does not open a browser with --no-open (R3.6)', async () => {
    const h = harness()
    const run = runStart({ ...defaults, open: false }, h.deps)
    await h.supervisor.started
    h.supervisor.emit({ kind: 'ready', origin: 'http://127.0.0.1:3000' })
    await tick()
    expect(h.out.join('\n')).toContain('http://127.0.0.1:3000')
    expect(h.opened).toEqual([])
    h.signal('SIGINT')
    h.supervisor.emit({ kind: 'exit', code: 0, requested: true })
    expect(await run).toBe(0)
  })

  it('warns and keeps running when the browser cannot be opened', async () => {
    const h = harness({
      openBrowser: () => {
        throw new Error('no opener')
      },
    })
    const run = runStart(defaults, h.deps)
    await h.supervisor.started
    h.supervisor.emit({ kind: 'ready', origin: 'http://127.0.0.1:3000' })
    await tick()
    expect(h.err.join('\n')).toMatch(/could not open the browser \(no opener\)/)
    expect(h.supervisor.state.phase).toBe('ready')
    expect(h.supervisor.stopCalls).toBe(0)
    h.signal('SIGINT')
    h.supervisor.emit({ kind: 'exit', code: 0, requested: true })
    expect(await run).toBe(0)
  })
})

describe('runStart failures', () => {
  it('exits 1 with the stderr tail when the server exits during startup (R3.8)', async () => {
    const h = harness()
    const run = runStart(defaults, h.deps)
    await h.supervisor.started
    h.supervisor.stderrText = 'Error: Cannot find module "next"\n    at load\n'
    h.supervisor.emit({ kind: 'exit', code: 7, requested: false })
    expect(await run).toBe(1)
    const msg = h.err.join('\n')
    expect(msg).toMatch(/failed to start \(exit code 7\)/)
    expect(msg).toContain('Error: Cannot find module "next"')
    expect(h.out).toEqual([])
    expect(h.opened).toEqual([])
  })

  it('falls back to stdout output when stderr is empty', async () => {
    const h = harness()
    const run = runStart(defaults, h.deps)
    await h.supervisor.started
    h.supervisor.stdoutText = 'listen failed\n'
    h.supervisor.emit({ kind: 'exit', code: 1, requested: false })
    expect(await run).toBe(1)
    expect(h.err.join('\n')).toContain('listen failed')
  })

  it('exits 1 after the start timeout', async () => {
    const h = harness()
    const run = runStart(defaults, h.deps)
    await h.supervisor.started
    h.supervisor.emit({ kind: 'timeout' })
    h.supervisor.emit({ kind: 'exit', code: null, requested: true })
    expect(await run).toBe(1)
    expect(h.err.join('\n')).toMatch(/did not become ready within 60 s/)
  })

  it('reports port-in-use when the server hits EADDRINUSE after the pre-check (R3.7)', async () => {
    const h = harness()
    const run = runStart(defaults, h.deps)
    await h.supervisor.started
    h.supervisor.stderrText = 'Error: listen EADDRINUSE: address already in use 127.0.0.1:3000\n'
    h.supervisor.emit({ kind: 'exit', code: 1, requested: false })
    expect(await run).toBe(1)
    const msg = h.err.join('\n')
    expect(msg).toContain('port 3000 is already in use')
    expect(msg).toContain('--port')
  })

  it('exits 1 when the server stops on its own after Ready', async () => {
    const h = harness()
    const run = runStart(defaults, h.deps)
    await h.supervisor.started
    h.supervisor.emit({ kind: 'ready', origin: 'http://127.0.0.1:3000' })
    await tick()
    h.supervisor.stderrText = 'FATAL: out of memory\n'
    h.supervisor.emit({ kind: 'exit', code: 134, requested: false })
    expect(await run).toBe(1)
    const msg = h.err.join('\n')
    expect(msg).toMatch(/stopped unexpectedly \(exit code 134\)/)
    expect(msg).toContain('FATAL: out of memory')
    expect(h.signalSubscribed()).toBe(false)
  })
})

describe('runStart signals (R3.10)', () => {
  it('stops the server once on repeated signals and exits 0', async () => {
    const h = harness()
    const run = runStart(defaults, h.deps)
    await h.supervisor.started
    h.supervisor.emit({ kind: 'ready', origin: 'http://127.0.0.1:3000' })
    await tick()
    h.signal('SIGINT')
    h.signal('SIGTERM')
    expect(h.supervisor.stopCalls).toBe(1)
    expect(h.supervisor.state.phase).toBe('stopping')
    h.supervisor.emit({ kind: 'exit', code: 0, requested: true })
    expect(await run).toBe(0)
    expect(h.signalSubscribed()).toBe(false)
  })

  it('stops the server and exits 0 on a signal during startup, without printing or opening', async () => {
    const h = harness()
    const run = runStart(defaults, h.deps)
    await h.supervisor.started
    h.signal('SIGINT')
    expect(h.supervisor.stopCalls).toBe(1)
    h.supervisor.emit({ kind: 'exit', code: null, requested: true })
    expect(await run).toBe(0)
    expect(h.out).toEqual([])
    expect(h.opened).toEqual([])
  })
})

describe('openInDefaultBrowser', () => {
  it.each([
    'https://127.0.0.1:3000',
    'http://localhost:3000',
    'http://127.0.0.1:3000/path',
    'http://127.0.0.1:3000/?x=1&calc',
    'http://127.0.0.1:3000" & calc & "',
    'http://127.0.0.1',
    'file:///etc/passwd',
    'javascript:alert(1)',
  ])('refuses %s before spawning anything', (url) => {
    for (const platform of ['win32', 'darwin', 'linux'] as const) {
      expect(() => openInDefaultBrowser(url, platform)).toThrow(/Refusing to open/)
    }
  })
})
