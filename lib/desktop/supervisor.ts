/**
 * ServerSupervisor adapter (design section 4): runs one Server_Process at a
 * time and drives the pure reducer in `supervisor-state.ts` from real events.
 *
 * Shared by the Start_Command (`cli/start.ts`, bundled by esbuild) and the
 * Electron main process, so it imports only Node built-ins and sibling
 * `lib/desktop` modules. Everything with side effects is injected through
 * `SupervisorDeps`; `nodeSupervisorDeps()` builds the real ones.
 *
 * Lifecycle, per attempt:
 * - `start()` spawns the child (R5.2), dispatches `spawned`, arms the start
 *   timer (`startTimeoutMs`: default 60 s for the Start_Command; the
 *   Desktop_Shell passes 120 s, R5.6) and polls `GET <origin>/` until the status is below
 *   500, which dispatches `ready`.
 * - Entering `stopping` (a `stop()` call or the start timeout) requests a
 *   graceful shutdown and arms a 10 s force timer (R8.3). When it fires, the
 *   process tree is killed with the shared `killTree` helper (R8.4).
 * - Whenever the process is gone, an `exit` event is dispatched exactly once,
 *   with `requested` true when the supervisor was stopping it.
 *
 * Graceful shutdown request:
 * - With an IPC channel (`ipc: true`, used by the Desktop_Shell), the parent
 *   calls `child.disconnect()`. The desktop entry's parent watch
 *   (`parent-watch.ts`) sees `disconnect` and calls `process.exit`, whose exit
 *   hook stops the server's Salesforce_CLI and Git children. This works on
 *   every platform.
 * - Without IPC on POSIX, the child gets SIGTERM; the standalone Next.js
 *   server exits on SIGTERM.
 * - Without IPC on Windows there is no graceful signal: `child.kill()` maps to
 *   TerminateProcess on the Node process alone and would orphan its children.
 *   The supervisor therefore goes straight to the tree kill
 *   (`taskkill /T /F`). The Start_Command on Windows still shuts down
 *   gracefully on Ctrl+C because the console delivers it to the child too.
 *
 * Output: stdout and stderr are forwarded to `onOutput` listeners (for the
 * Server_Log, R5.10) and kept in a bounded buffer per attempt, read with
 * `recentOutput()` for the Startup_Error_Window (R7.1) and the Start_Command's
 * startup failure message (R3.8). `portInUse()` reports EADDRINUSE in stderr
 * (R3.7, R5.4).
 */

import { spawn as nodeSpawn } from 'node:child_process'
import { STARTUP_ERROR_TAIL_LINES, tailLines } from './log-tail'
import { isPortInUseOutput } from './ports'
import { killTree as nodeKillTree } from './server-children'
import {
  type SupervisorEvent,
  type SupervisorSnapshot,
  initialSupervisorState,
  isTerminal,
  reduce,
} from './supervisor-state'

export * from './supervisor-state'
export { getFreePort, isPortFree, isPortInUseOutput, LOOPBACK_HOST } from './ports'

export const START_TIMEOUT_MS = 60_000
export const STOP_TIMEOUT_MS = 10_000
export const READY_POLL_INTERVAL_MS = 250
export const READY_PROBE_TIMEOUT_MS = 2_000
/** How long to wait for stdio to drain after `exit` before reporting it. */
export const EXIT_DRAIN_MS = 500
/** Characters of recent output kept per stream. */
export const OUTPUT_BUFFER_CHARS = 64 * 1024

export type OutputStream = 'stdout' | 'stderr'

/** The parts of a ChildProcess the supervisor uses; tests pass a fake. */
export interface SupervisedChild {
  readonly pid?: number | undefined
  readonly connected?: boolean
  readonly stdout?: DataSource | null
  readonly stderr?: DataSource | null
  kill(signal?: NodeJS.Signals | number): boolean
  disconnect?(): void
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown
  on(event: 'close', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
}

export interface DataSource {
  on(event: 'data', listener: (chunk: Buffer | string) => void): unknown
}

export interface SpawnRequest {
  command: string
  args: readonly string[]
  cwd: string
  env: Record<string, string | undefined>
  /** Open an IPC channel to the child (enables graceful shutdown by disconnect). */
  ipc: boolean
}

export interface TimerApi {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export interface SupervisorDeps {
  spawn(request: SpawnRequest): SupervisedChild
  /** Resolves with the HTTP status of `url`; rejects when the server does not answer. */
  probe(url: string): Promise<number>
  /** Kills the process tree of `pid`; calls `fallback` when that is not possible. */
  killTree(pid: number | undefined, fallback: () => void): void
  timers: TimerApi
  platform: NodeJS.Platform
  startTimeoutMs?: number
  stopTimeoutMs?: number
  pollIntervalMs?: number
  exitDrainMs?: number
  outputBufferChars?: number
}

export interface StartOptions {
  command: string
  args: readonly string[]
  cwd: string
  env: Record<string, string | undefined>
  port: number
  /** Server_Origin, e.g. `http://127.0.0.1:3000`. */
  origin: string
  ipc?: boolean
}

export type StateListener = (state: SupervisorSnapshot) => void
export type OutputListener = (stream: OutputStream, chunk: string) => void

export interface ServerSupervisor {
  /**
   * Starts a Server_Process (or a new attempt after `stopped`/`failed`).
   * Resolves with the first `ready`, `stopped`, or `failed` snapshot.
   */
  start(options: StartOptions): Promise<SupervisorSnapshot>
  /** Stops the Server_Process. Resolves with the terminal snapshot. */
  stop(): Promise<SupervisorSnapshot>
  getState(): SupervisorSnapshot
  /** Calls `listener` on every state change. Returns an unsubscribe function. */
  subscribe(listener: StateListener): () => void
  /** Calls `listener` with every chunk of child output. Returns an unsubscribe function. */
  onOutput(listener: OutputListener): () => void
  /** Last `lines` lines of the current attempt's output (stderr by default). */
  recentOutput(stream?: OutputStream, lines?: number): string[]
  /** True when the current attempt's stderr reports EADDRINUSE. */
  portInUse(): boolean
}

/** Real dependencies: `child_process.spawn`, `fetch`, global timers, `killTree`. */
export function nodeSupervisorDeps(overrides: Partial<SupervisorDeps> = {}): SupervisorDeps {
  const platform = overrides.platform ?? process.platform
  return {
    spawn: (request) =>
      nodeSpawn(request.command, [...request.args], {
        cwd: request.cwd,
        env: request.env as NodeJS.ProcessEnv,
        stdio: request.ipc ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['ignore', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true, // R5.8
        // `killTree` signals the process group on POSIX, so the child leads one.
        detached: platform !== 'win32',
      }),
    probe: httpStatus,
    killTree: nodeKillTree,
    timers: {
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
    },
    platform,
    ...overrides,
  }
}

/** Status of `GET url` without following redirects; rejects on connection errors. */
export async function httpStatus(url: string): Promise<number> {
  const response = await fetch(url, {
    redirect: 'manual',
    signal: AbortSignal.timeout(READY_PROBE_TIMEOUT_MS),
  })
  await response.body?.cancel().catch(() => undefined)
  return response.status
}

export function isReadyStatus(status: number): boolean {
  return Number.isInteger(status) && status > 0 && status < 500
}

class BoundedText {
  private text = ''
  constructor(private readonly limit: number) {}
  append(chunk: string): void {
    this.text += chunk
    if (this.text.length > this.limit) {
      const cut = this.text.length - this.limit
      // Drop whole lines where possible so the tail starts on a line boundary.
      const newline = this.text.indexOf('\n', cut)
      this.text = this.text.slice(newline === -1 ? cut : newline + 1)
    }
  }
  value(): string {
    return this.text
  }
}

interface Attempt {
  readonly id: number
  readonly origin: string
  child: SupervisedChild | null
  exited: boolean
  exitCode: number | null
  shutdownRequested: boolean
  startTimer: unknown
  pollTimer: unknown
  forceTimer: unknown
  drainTimer: unknown
  readonly output: Record<OutputStream, BoundedText>
}

export function createServerSupervisor(deps: SupervisorDeps): ServerSupervisor {
  const startTimeoutMs = deps.startTimeoutMs ?? START_TIMEOUT_MS
  const stopTimeoutMs = deps.stopTimeoutMs ?? STOP_TIMEOUT_MS
  const pollIntervalMs = deps.pollIntervalMs ?? READY_POLL_INTERVAL_MS
  const exitDrainMs = deps.exitDrainMs ?? EXIT_DRAIN_MS
  const bufferChars = deps.outputBufferChars ?? OUTPUT_BUFFER_CHARS
  const { timers } = deps

  let state: SupervisorSnapshot = initialSupervisorState()
  let started = false
  let attempt: Attempt | null = null
  let nextId = 1
  const stateListeners = new Set<StateListener>()
  const outputListeners = new Set<OutputListener>()
  const waiters: Array<{ done: (s: SupervisorSnapshot) => boolean; resolve: (s: SupervisorSnapshot) => void }> = []

  const clear = (handle: unknown) => {
    if (handle !== null && handle !== undefined) timers.clearTimeout(handle)
  }

  function dispatch(event: SupervisorEvent): void {
    const previous = state
    const next = reduce(previous, event)
    if (next === previous) return
    state = next
    const current = attempt
    if (current) {
      if (next.phase !== 'starting') {
        clear(current.startTimer)
        clear(current.pollTimer)
        current.startTimer = current.pollTimer = null
      }
      if (next.phase === 'stopping' && previous.phase !== 'stopping') requestShutdown(current)
      if (isTerminal(next)) {
        clear(current.forceTimer)
        current.forceTimer = null
      }
    }
    for (const listener of [...stateListeners]) listener(next)
    for (let i = waiters.length - 1; i >= 0; i--) {
      const waiter = waiters[i]!
      if (waiter.done(next)) {
        waiters.splice(i, 1)
        waiter.resolve(next)
      }
    }
  }

  function waitFor(done: (s: SupervisorSnapshot) => boolean): Promise<SupervisorSnapshot> {
    if (done(state)) return Promise.resolve(state)
    return new Promise((resolve) => waiters.push({ done, resolve }))
  }

  function finish(current: Attempt): void {
    if (current.exited) return
    current.exited = true
    clear(current.drainTimer)
    current.drainTimer = null
    if (attempt !== current) return
    dispatch({ kind: 'exit', code: current.exitCode, requested: state.phase === 'stopping' })
  }

  function forceKill(current: Attempt): void {
    if (current.exited) return
    const child = current.child
    deps.killTree(child?.pid, () => {
      try {
        child?.kill('SIGKILL')
      } catch {
        // Already gone.
      }
    })
  }

  function requestShutdown(current: Attempt): void {
    if (current.shutdownRequested || current.exited) return
    current.shutdownRequested = true
    const child = current.child
    if (!child) return
    current.forceTimer = timers.setTimeout(() => {
      current.forceTimer = null
      forceKill(current)
    }, stopTimeoutMs)
    try {
      if (child.connected === true && typeof child.disconnect === 'function') {
        child.disconnect()
      } else if (deps.platform !== 'win32') {
        child.kill('SIGTERM')
      } else {
        clear(current.forceTimer)
        current.forceTimer = null
        forceKill(current)
      }
    } catch {
      forceKill(current)
    }
  }

  function record(current: Attempt, stream: OutputStream, chunk: Buffer | string): void {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    current.output[stream].append(text)
    for (const listener of [...outputListeners]) listener(stream, text)
  }

  function poll(current: Attempt): void {
    current.pollTimer = null
    if (attempt !== current || state.phase !== 'starting' || current.exited) return
    deps.probe(`${current.origin}/`).then(
      (status) => {
        if (attempt !== current || state.phase !== 'starting') return
        if (isReadyStatus(status)) dispatch({ kind: 'ready', origin: current.origin })
        else schedulePoll(current)
      },
      () => schedulePoll(current),
    )
  }

  function schedulePoll(current: Attempt): void {
    if (attempt !== current || state.phase !== 'starting' || current.exited) return
    current.pollTimer = timers.setTimeout(() => poll(current), pollIntervalMs)
  }

  function launch(options: StartOptions): void {
    const current: Attempt = {
      id: nextId++,
      origin: options.origin.replace(/\/+$/, ''),
      child: null,
      exited: false,
      exitCode: null,
      shutdownRequested: false,
      startTimer: null,
      pollTimer: null,
      forceTimer: null,
      drainTimer: null,
      output: { stdout: new BoundedText(bufferChars), stderr: new BoundedText(bufferChars) },
    }
    attempt = current

    let child: SupervisedChild
    try {
      child = deps.spawn({
        command: options.command,
        args: options.args,
        cwd: options.cwd,
        env: options.env,
        ipc: options.ipc ?? false,
      })
    } catch (error) {
      record(current, 'stderr', `${describeError(error)}\n`)
      finish(current)
      return
    }
    current.child = child

    child.stdout?.on('data', (chunk) => record(current, 'stdout', chunk))
    child.stderr?.on('data', (chunk) => record(current, 'stderr', chunk))
    child.on('error', (error) => {
      // A spawn failure (no pid) may not be followed by 'exit'.
      if (child.pid === undefined) {
        record(current, 'stderr', `${describeError(error)}\n`)
        finish(current)
      }
    })
    child.on('exit', (code) => {
      current.exitCode = code
      // Let buffered stderr arrive before reporting, but do not wait for
      // 'close' forever if a grandchild still holds the pipes.
      current.drainTimer = timers.setTimeout(() => finish(current), exitDrainMs)
    })
    child.on('close', (code) => {
      if (current.exitCode === null) current.exitCode = code
      finish(current)
    })

    if (child.pid !== undefined) dispatch({ kind: 'spawned', pid: child.pid })
    if (current.exited || attempt !== current || state.phase !== 'starting') return
    current.startTimer = timers.setTimeout(() => {
      current.startTimer = null
      if (attempt === current) dispatch({ kind: 'timeout' })
    }, startTimeoutMs)
    poll(current)
  }

  return {
    start(options) {
      if (!started) {
        started = true
      } else if (isTerminal(state)) {
        dispatch({ kind: 'restart' })
      } else {
        return Promise.reject(new Error(`The Server_Process is already ${state.phase}.`))
      }
      const result = waitFor((s) => s.phase === 'ready' || isTerminal(s))
      launch(options)
      return result
    },
    stop() {
      if (!started || isTerminal(state)) return Promise.resolve(state)
      const result = waitFor(isTerminal)
      dispatch({ kind: 'stop' })
      return result
    },
    getState: () => state,
    subscribe(listener) {
      stateListeners.add(listener)
      return () => stateListeners.delete(listener)
    },
    onOutput(listener) {
      outputListeners.add(listener)
      return () => outputListeners.delete(listener)
    },
    recentOutput(stream = 'stderr', lines = STARTUP_ERROR_TAIL_LINES) {
      return attempt ? tailLines(attempt.output[stream].value(), lines) : []
    },
    portInUse() {
      return attempt ? isPortInUseOutput(attempt.output.stderr.value()) : false
    },
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
