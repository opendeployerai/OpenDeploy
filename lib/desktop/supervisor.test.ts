import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  type SupervisedChild,
  type SupervisorDeps,
  type SupervisorSnapshot,
  OUTPUT_BUFFER_CHARS,
  createServerSupervisor,
  getFreePort,
  isPortFree,
  isPortInUseOutput,
  isReadyStatus,
} from './supervisor'

class FakeChild extends EventEmitter {
  pid: number | undefined = 4242
  connected: boolean | undefined = undefined
  stdout = new EventEmitter()
  stderr = new EventEmitter()
  kills: Array<NodeJS.Signals | number | undefined> = []
  disconnects = 0
  kill(signal?: NodeJS.Signals | number) {
    this.kills.push(signal)
    return true
  }
  disconnect() {
    this.disconnects++
    this.connected = false
  }
  /** Simulates the process ending and its stdio closing. */
  end(code: number | null) {
    this.emit('exit', code, null)
    this.emit('close', code, null)
  }
}

const ORIGIN = 'http://127.0.0.1:3000'
const OPTIONS = { command: 'node', args: ['server.js'], cwd: '/srv', env: {}, port: 3000, origin: ORIGIN }

function setup(overrides: Partial<SupervisorDeps> = {}) {
  const child = new FakeChild()
  let status: number | Error = new Error('ECONNREFUSED')
  const killTree = vi.fn((_pid: number | undefined, _fallback: () => void) => {})
  const deps: SupervisorDeps = {
    spawn: () => child as unknown as SupervisedChild,
    probe: async () => {
      if (status instanceof Error) throw status
      return status
    },
    killTree,
    timers: { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout) },
    platform: 'linux',
    ...overrides,
  }
  const supervisor = createServerSupervisor(deps)
  return { supervisor, child, killTree, setStatus: (s: number | Error) => (status = s) }
}

describe('ServerSupervisor adapter (smoke)', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('becomes ready once the root URL answers below 500', async () => {
    const { supervisor, setStatus } = setup()
    const started = supervisor.start(OPTIONS)
    expect(supervisor.getState()).toMatchObject({ phase: 'starting', pid: 4242 })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(supervisor.getState().phase).toBe('starting')
    setStatus(503)
    await vi.advanceTimersByTimeAsync(500)
    expect(supervisor.getState().phase).toBe('starting')
    setStatus(307)
    await vi.advanceTimersByTimeAsync(500)
    await expect(started).resolves.toMatchObject({ phase: 'ready', origin: ORIGIN })
  })

  it('reports a startup exit as failed with the stderr tail and port-in-use detection', async () => {
    const { supervisor, child } = setup()
    const started = supervisor.start(OPTIONS)
    child.stderr.emit('data', Buffer.from('Error: listen EADDRINUSE: address already in use 127.0.0.1:3000\n'))
    child.end(1)
    await expect(started).resolves.toMatchObject({ phase: 'failed', failure: 'startup-exit', exitCode: 1 })
    expect(supervisor.recentOutput()).toEqual(['Error: listen EADDRINUSE: address already in use 127.0.0.1:3000'])
    expect(supervisor.portInUse()).toBe(true)
  })

  it('stops a child that is not ready within 60 s and fails with timeout', async () => {
    const { supervisor, child } = setup()
    const started = supervisor.start(OPTIONS)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(supervisor.getState()).toMatchObject({ phase: 'stopping', failure: 'timeout' })
    expect(child.kills).toEqual(['SIGTERM'])
    child.end(null)
    await expect(started).resolves.toMatchObject({ phase: 'failed', failure: 'timeout' })
  })

  it('requests a graceful stop, then force-kills the tree after 10 s', async () => {
    const { supervisor, child, killTree, setStatus } = setup()
    setStatus(200)
    await supervisor.start(OPTIONS)
    const stopped = supervisor.stop()
    expect(child.kills).toEqual(['SIGTERM'])
    await vi.advanceTimersByTimeAsync(9_999)
    expect(killTree).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(killTree).toHaveBeenCalledWith(4242, expect.any(Function))
    child.end(null)
    await expect(stopped).resolves.toMatchObject({ phase: 'stopped' })
  })

  it('uses IPC disconnect as the graceful request when a channel is open', async () => {
    const { supervisor, child, killTree, setStatus } = setup({ platform: 'win32' })
    child.connected = true
    setStatus(200)
    await supervisor.start({ ...OPTIONS, ipc: true })
    const stopped = supervisor.stop()
    expect(child.disconnects).toBe(1)
    expect(child.kills).toEqual([])
    child.end(0)
    await expect(stopped).resolves.toMatchObject({ phase: 'stopped', exitCode: 0 })
    expect(killTree).not.toHaveBeenCalled()
  })

  it('tree-kills at once on Windows without IPC', async () => {
    const { supervisor, child, killTree, setStatus } = setup({ platform: 'win32' })
    setStatus(200)
    await supervisor.start(OPTIONS)
    void supervisor.stop()
    expect(child.kills).toEqual([])
    expect(killTree).toHaveBeenCalledWith(4242, expect.any(Function))
  })

  it('treats an unrequested exit while ready as unexpected and allows a restart', async () => {
    const { supervisor, child, setStatus } = setup()
    setStatus(200)
    await supervisor.start(OPTIONS)
    child.end(1)
    await vi.advanceTimersByTimeAsync(0)
    expect(supervisor.getState()).toMatchObject({ phase: 'failed', failure: 'unexpected-exit' })
    const again = supervisor.start(OPTIONS)
    expect(supervisor.getState()).toMatchObject({ phase: 'starting', attempt: 2 })
    await vi.advanceTimersByTimeAsync(0)
    await expect(again).resolves.toMatchObject({ phase: 'ready', attempt: 2 })
  })

  it('reports a spawn error without a pid as a startup exit', async () => {
    const { supervisor, child } = setup()
    child.pid = undefined
    const started = supervisor.start(OPTIONS)
    child.emit('error', new Error('spawn node ENOENT'))
    await expect(started).resolves.toMatchObject({ phase: 'failed', failure: 'startup-exit' })
    expect(supervisor.recentOutput()).toEqual(['spawn node ENOENT'])
  })
})

describe('port helpers', () => {
  it('classifies ready statuses and EADDRINUSE output', () => {
    expect(isReadyStatus(200)).toBe(true)
    expect(isReadyStatus(499)).toBe(true)
    expect(isReadyStatus(500)).toBe(false)
    expect(isPortInUseOutput('listen EADDRINUSE: address already in use')).toBe(true)
    expect(isPortInUseOutput('listening on 3000')).toBe(false)
  })

  it('gets a free port and sees it as free, then busy while bound', async () => {
    const port = await getFreePort()
    expect(port).toBeGreaterThan(0)
    expect(await isPortFree(port)).toBe(true)
    const { createServer } = await import('node:net')
    const server = createServer()
    await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve))
    try {
      expect(await isPortFree(port)).toBe(false)
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })
})

/** A probe whose answers the test controls; each call returns a pending promise. */
function controlledProbe() {
  const calls: Array<{ url: string; resolve: (status: number) => void; reject: (error: Error) => void }> = []
  const probe = (url: string) =>
    new Promise<number>((resolve, reject) => {
      calls.push({ url, resolve, reject })
    })
  return { probe, calls }
}

function setupMany(overrides: Partial<SupervisorDeps> = {}) {
  const children: FakeChild[] = []
  const killTree = vi.fn((_pid: number | undefined, _fallback: () => void) => {})
  const deps: SupervisorDeps = {
    spawn: () => {
      const child = new FakeChild()
      child.pid = 1000 + children.length
      children.push(child)
      return child as unknown as SupervisedChild
    },
    probe: async () => {
      throw new Error('ECONNREFUSED')
    },
    killTree,
    timers: { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout) },
    platform: 'linux',
    ...overrides,
  }
  const supervisor = createServerSupervisor(deps)
  const snapshots: SupervisorSnapshot[] = []
  supervisor.subscribe((s) => snapshots.push(s))
  return { supervisor, children, killTree, snapshots }
}

describe('ServerSupervisor adapter (detailed)', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('keeps polling on statuses of 500 and above, then becomes ready (R5.5)', async () => {
    const statuses = [500, 502, 503, 599, 404]
    const probe = vi.fn(async (_url: string) => statuses.shift()!)
    const { supervisor } = setupMany({ probe })
    const started = supervisor.start(OPTIONS)
    await vi.advanceTimersByTimeAsync(250 * 4)
    await expect(started).resolves.toMatchObject({ phase: 'ready', origin: ORIGIN })
    expect(probe).toHaveBeenCalledTimes(5)
    expect(probe).toHaveBeenCalledWith(`${ORIGIN}/`)
  })

  it('keeps polling while the probe rejects and probes the origin root without a double slash', async () => {
    const probe = vi.fn(async (_url: string): Promise<number> => {
      throw new Error('ECONNREFUSED')
    })
    const { supervisor } = setupMany({ probe })
    void supervisor.start({ ...OPTIONS, origin: `${ORIGIN}/` })
    await vi.advanceTimersByTimeAsync(250 * 10)
    expect(probe).toHaveBeenCalledTimes(11)
    expect(probe.mock.calls.every(([url]) => url === `${ORIGIN}/`)).toBe(true)
    expect(supervisor.getState().phase).toBe('starting')
  })

  it('dispatches ready exactly once and stops probing afterwards', async () => {
    const probe = vi.fn(async () => 200)
    const { supervisor, snapshots } = setupMany({ probe })
    await supervisor.start(OPTIONS)
    await vi.advanceTimersByTimeAsync(70_000)
    expect(snapshots.filter((s) => s.phase === 'ready')).toHaveLength(1)
    expect(probe).toHaveBeenCalledTimes(1)
    // The start timer was cleared: no timeout after Ready.
    expect(supervisor.getState().phase).toBe('ready')
  })

  it('dispatches one exit when both exit and close fire', async () => {
    const { supervisor, children, snapshots } = setupMany({ probe: async () => 200 })
    await supervisor.start(OPTIONS)
    children[0]!.end(1)
    await vi.advanceTimersByTimeAsync(1_000)
    children[0]!.emit('close', 1, null)
    expect(snapshots.filter((s) => s.phase === 'failed')).toHaveLength(1)
    expect(supervisor.getState()).toMatchObject({ phase: 'failed', failure: 'unexpected-exit', exitCode: 1 })
  })

  it('reports exit after the drain delay when close never fires', async () => {
    const { supervisor, children } = setupMany({ probe: async () => 200 })
    await supervisor.start(OPTIONS)
    children[0]!.emit('exit', 7, null)
    await vi.advanceTimersByTimeAsync(499)
    expect(supervisor.getState().phase).toBe('ready')
    children[0]!.stderr.emit('data', 'late stderr\n')
    await vi.advanceTimersByTimeAsync(1)
    expect(supervisor.getState()).toMatchObject({ phase: 'failed', exitCode: 7 })
    expect(supervisor.recentOutput()).toEqual(['late stderr'])
  })

  it('ignores events from a previous attempt after a restart', async () => {
    const { probe, calls } = controlledProbe()
    const { supervisor, children } = setupMany({ probe })
    const first = supervisor.start(OPTIONS)
    expect(calls).toHaveLength(1)
    children[0]!.stderr.emit('data', 'boom\n')
    children[0]!.end(1)
    await expect(first).resolves.toMatchObject({ phase: 'failed', attempt: 1 })

    const second = supervisor.start(OPTIONS)
    expect(supervisor.getState()).toMatchObject({ phase: 'starting', attempt: 2, pid: 1001 })
    expect(supervisor.recentOutput()).toEqual([])

    // The first attempt's in-flight probe answers, and its child emits more events.
    calls[0]!.resolve(200)
    children[0]!.stderr.emit('data', 'stale\n')
    children[0]!.end(0)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(supervisor.getState()).toMatchObject({ phase: 'starting', attempt: 2 })
    expect(supervisor.recentOutput()).toEqual([])

    calls[calls.length - 1]!.resolve(200)
    await expect(second).resolves.toMatchObject({ phase: 'ready', attempt: 2, pid: 1001 })
  })

  it('rejects start() while a process is starting or ready', async () => {
    const { supervisor } = setupMany({ probe: async () => 200 })
    const started = supervisor.start(OPTIONS)
    await expect(supervisor.start(OPTIONS)).rejects.toThrow(/already starting/)
    await started
    await expect(supervisor.start(OPTIONS)).rejects.toThrow(/already ready/)
  })

  it('stop() during starting requests shutdown, stops polling, and ends in stopped (R8.2)', async () => {
    const { probe, calls } = controlledProbe()
    const { supervisor, children, killTree } = setupMany({ probe })
    const started = supervisor.start(OPTIONS)
    const stopped = supervisor.stop()
    expect(supervisor.getState().phase).toBe('stopping')
    expect(children[0]!.kills).toEqual(['SIGTERM'])

    // A probe answer after the stop request does not make it ready.
    calls[0]!.resolve(200)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(calls).toHaveLength(1)
    expect(supervisor.getState().phase).toBe('stopping')

    children[0]!.end(null)
    await expect(stopped).resolves.toMatchObject({ phase: 'stopped', failure: null })
    await expect(started).resolves.toMatchObject({ phase: 'stopped' })
    // No timeout fires later.
    await vi.advanceTimersByTimeAsync(70_000)
    expect(supervisor.getState().phase).toBe('stopped')
    expect(killTree).not.toHaveBeenCalled()
  })

  it('stop() when already stopped resolves at once without signalling again', async () => {
    const { supervisor, children, killTree, snapshots } = setupMany({ probe: async () => 200 })
    await supervisor.start(OPTIONS)
    const first = supervisor.stop()
    children[0]!.end(0)
    const done = await first
    const count = snapshots.length
    await expect(supervisor.stop()).resolves.toBe(done)
    expect(children[0]!.kills).toEqual(['SIGTERM'])
    expect(snapshots).toHaveLength(count)
    expect(killTree).not.toHaveBeenCalled()
  })

  it('stop() before start() resolves with the initial state', async () => {
    const { supervisor, children } = setupMany()
    await expect(supervisor.stop()).resolves.toMatchObject({ phase: 'starting', attempt: 1 })
    expect(children).toHaveLength(0)
  })

  it('does not force-kill when the graceful exit arrives before 10 s (R8.3)', async () => {
    const { supervisor, children, killTree } = setupMany({ probe: async () => 200 })
    await supervisor.start(OPTIONS)
    const stopped = supervisor.stop()
    await vi.advanceTimersByTimeAsync(5_000)
    children[0]!.end(0)
    await expect(stopped).resolves.toMatchObject({ phase: 'stopped', exitCode: 0 })
    await vi.advanceTimersByTimeAsync(20_000)
    expect(killTree).not.toHaveBeenCalled()
    expect(children[0]!.kills).toEqual(['SIGTERM'])
  })

  it('sends SIGTERM on POSIX when no IPC channel is connected', async () => {
    for (const platform of ['darwin', 'linux'] as const) {
      const { supervisor, children } = setupMany({ platform, probe: async () => 200 })
      // ipc requested, but the channel is already gone.
      await supervisor.start({ ...OPTIONS, ipc: true })
      children[0]!.connected = false
      void supervisor.stop()
      expect(children[0]!.kills).toEqual(['SIGTERM'])
      expect(children[0]!.disconnects).toBe(0)
    }
  })

  it('force-kill falls back to SIGKILL when the tree kill cannot run (R8.4)', async () => {
    const killTree = vi.fn((_pid: number | undefined, fallback: () => void) => fallback())
    const { supervisor, children } = setupMany({ killTree, probe: async () => 200 })
    await supervisor.start(OPTIONS)
    const stopped = supervisor.stop()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(killTree).toHaveBeenCalledTimes(1)
    expect(killTree).toHaveBeenCalledWith(1000, expect.any(Function))
    expect(children[0]!.kills).toEqual(['SIGTERM', 'SIGKILL'])
    children[0]!.end(null)
    await expect(stopped).resolves.toMatchObject({ phase: 'stopped' })
  })

  it('force-kills at once when the graceful request throws', async () => {
    const { supervisor, children, killTree } = setupMany({ probe: async () => 200 })
    await supervisor.start(OPTIONS)
    children[0]!.kill = () => {
      throw new Error('EPERM')
    }
    void supervisor.stop()
    expect(killTree).toHaveBeenCalledWith(1000, expect.any(Function))
  })

  it('reports a throwing spawn as a startup exit with the error message (R7.1)', async () => {
    const { supervisor } = setupMany({
      spawn: () => {
        throw new Error('spawn EACCES')
      },
    })
    await expect(supervisor.start(OPTIONS)).resolves.toMatchObject({ phase: 'failed', failure: 'startup-exit' })
    expect(supervisor.recentOutput()).toEqual(['spawn EACCES'])
  })

  it('bounds the output buffer per stream, cutting at a line boundary', async () => {
    const { supervisor, children } = setupMany({ outputBufferChars: 20 })
    const forwarded: string[] = []
    supervisor.onOutput((stream, chunk) => forwarded.push(`${stream}:${chunk}`))
    void supervisor.start(OPTIONS)
    const child = children[0]!
    child.stderr.emit('data', Buffer.from('aaaa\nbbbb\ncccc\ndddd\neeee\n'))
    expect(supervisor.recentOutput()).toEqual(['cccc', 'dddd', 'eeee'])
    child.stdout.emit('data', 'x'.repeat(50))
    expect(supervisor.recentOutput('stdout')).toEqual(['x'.repeat(20)])
    // stderr is unaffected by stdout volume.
    expect(supervisor.recentOutput('stderr')).toEqual(['cccc', 'dddd', 'eeee'])
    expect(supervisor.recentOutput('stderr', 1)).toEqual(['eeee'])
    // Listeners still receive every chunk in full.
    expect(forwarded).toEqual(['stderr:aaaa\nbbbb\ncccc\ndddd\neeee\n', `stdout:${'x'.repeat(50)}`])
  })

  it('keeps the default buffer at 64 KiB per stream', async () => {
    const { supervisor, children } = setupMany()
    void supervisor.start(OPTIONS)
    const line = `${'y'.repeat(99)}\n`
    for (let i = 0; i < 2_000; i++) children[0]!.stderr.emit('data', line)
    const tail = supervisor.recentOutput('stderr', 10_000)
    expect(tail.length).toBeLessThanOrEqual(Math.ceil(OUTPUT_BUFFER_CHARS / line.length))
    expect(tail.length).toBeGreaterThan(OUTPUT_BUFFER_CHARS / line.length - 2)
    expect(tail.every((l) => l === 'y'.repeat(99))).toBe(true)
  })
})
