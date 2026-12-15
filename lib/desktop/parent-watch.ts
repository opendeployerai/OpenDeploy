/**
 * Parent-loss self-exit for the Server_Process (R8.5, design section 6).
 *
 * When the Desktop_Shell ends without stopping the Server_Process, the server
 * must notice and exit within 5 seconds. Two signals are watched:
 *
 * - the IPC channel: Node emits `disconnect` when the parent's end closes,
 *   which happens as soon as the parent process dies;
 * - the parent pid, polled every `intervalMs` (default 1 s): the parent is
 *   gone when `process.kill(ppid, 0)` throws ESRCH, or when `process.ppid`
 *   changes (on POSIX an orphan is re-parented, usually to pid 1).
 *
 * The exit goes through `process.exit`, so the `exit` hook installed by
 * `server-children.ts` stops every Salesforce_CLI and Git child (R8.7).
 *
 * The watch only starts when enabled: `OPENDEPLOY_WATCH_PARENT=1`, the
 * `--watch-parent` argument, or an IPC channel to the parent. It is installed
 * by the desktop entry (`desktop-entry.js` in the Server_Bundle, compiled from
 * `desktop-entry.ts`), never by `server.js` itself, so `pnpm start` and the
 * npm `opendeploy start` behave as before.
 */

export const WATCH_PARENT_ENV = 'OPENDEPLOY_WATCH_PARENT'
export const WATCH_PARENT_ARG = '--watch-parent'
export const DEFAULT_POLL_INTERVAL_MS = 1_000
/** Exit code used when the server exits because its parent is gone. */
export const PARENT_LOST_EXIT_CODE = 0

/** The parts of `process` the watch uses; tests pass a fake. */
export interface WatchedProcess {
  readonly ppid: number
  readonly pid: number
  /** True while an IPC channel to the parent is open. Undefined without IPC. */
  readonly connected?: boolean
  readonly env: Record<string, string | undefined>
  readonly argv: readonly string[]
  on(event: 'disconnect', listener: () => void): unknown
  removeListener(event: 'disconnect', listener: () => void): unknown
  kill(pid: number, signal: 0): unknown
  exit(code?: number): void
}

export interface TimerApi {
  setInterval(fn: () => void, ms: number): unknown
  clearInterval(handle: unknown): void
}

export interface ParentWatchOptions {
  proc?: WatchedProcess
  timers?: TimerApi
  intervalMs?: number
  log?: (message: string) => void
}

export interface ParentWatch {
  /** Stops watching without exiting. */
  stop(): void
}

/** True when the watch is requested by env flag, argument, or an IPC channel. */
export function isParentWatchEnabled(proc: Pick<WatchedProcess, 'env' | 'argv' | 'connected'>): boolean {
  const flag = proc.env[WATCH_PARENT_ENV]
  if (flag === '1' || flag === 'true') return true
  if (proc.argv.includes(WATCH_PARENT_ARG)) return true
  return proc.connected === true
}

/** True when `pid` names a live process. EPERM means it exists but is not ours. */
export function isProcessAlive(kill: WatchedProcess['kill'], pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

const defaultTimers: TimerApi = {
  setInterval(fn, ms) {
    const handle = setInterval(fn, ms)
    // The watch must never be what keeps the server running.
    handle.unref()
    return handle
  },
  clearInterval(handle) {
    clearInterval(handle as NodeJS.Timeout)
  },
}

/**
 * Starts watching the parent. Returns null when the watch is not enabled, so
 * the caller changes nothing in that case.
 */
export function startParentWatch(options: ParentWatchOptions = {}): ParentWatch | null {
  const proc = options.proc ?? (process as unknown as WatchedProcess)
  if (!isParentWatchEnabled(proc)) return null
  const timers = options.timers ?? defaultTimers
  const intervalMs = Math.min(options.intervalMs ?? DEFAULT_POLL_INTERVAL_MS, 2_000)
  const log = options.log ?? ((message: string) => process.stderr.write(`${message}\n`))
  const originalPpid = proc.ppid

  let active = true
  let handle: unknown = null

  const stop = () => {
    if (!active) return
    active = false
    proc.removeListener('disconnect', onDisconnect)
    if (handle !== null) timers.clearInterval(handle)
  }

  const lost = (reason: string) => {
    if (!active) return
    stop()
    log(`OpenDeployer: ${reason}; the server is exiting.`)
    proc.exit(PARENT_LOST_EXIT_CODE)
  }

  function onDisconnect() {
    lost('the connection to the desktop app closed')
  }

  const poll = () => {
    if (proc.ppid !== originalPpid) {
      lost(`the parent process ${originalPpid} ended`)
    } else if (!isProcessAlive(proc.kill.bind(proc), originalPpid)) {
      lost(`the parent process ${originalPpid} ended`)
    }
  }

  proc.on('disconnect', onDisconnect)
  // The parent may already be gone by the time the watch starts.
  // `connected` is false (not undefined) when an IPC channel existed and closed.
  if (proc.connected === false) {
    onDisconnect()
    return { stop }
  }
  handle = timers.setInterval(poll, intervalMs)
  poll()
  return { stop }
}
