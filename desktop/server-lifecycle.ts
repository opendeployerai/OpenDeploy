/**
 * Desktop server lifecycle (R5.2-R5.10, R8.2): chooses the port, starts the
 * Server_Process with the Bundled_Node through the shared ServerSupervisor,
 * writes its output to the Server_Log, and reports startup failures and
 * unexpected exits to the Desktop_Shell.
 *
 * - Port (R5.3, R5.4): the Preferred_Port 3000 when it is free, otherwise a
 *   free port chosen by the operating system. If the server still reports
 *   EADDRINUSE (the port was taken between the check and `listen`), one more
 *   attempt is made on an OS-chosen port.
 * - Environment (R5.7, R5.9): `buildChildEnv` copies the shell's environment,
 *   including every `OPENDEPLOY_*` variable, and sets only HOSTNAME=127.0.0.1
 *   and PORT. `OPENDEPLOY_DATA_DIR` is not set, so the Data_Directory is the
 *   one the npm and repository builds use.
 * - The child gets an IPC channel (`ipc: true`): a stop request disconnects it
 *   and the desktop entry's parent watch exits the server (R8.3, R8.5). The
 *   supervisor spawns with `windowsHide: true` (R5.8) and force-kills the tree
 *   after 10 s (R8.4).
 *
 * Electron-free, so tests drive it with real child processes.
 */
import { buildChildEnv, type Env } from '../lib/desktop/child-env'
import { getFreePort, isPortFree, LOOPBACK_HOST } from '../lib/desktop/ports'
import type { OutputStream, ServerSupervisor, SupervisorSnapshot } from '../lib/desktop/supervisor'

export const PREFERRED_PORT = 3000

/**
 * How long the Desktop_Shell waits for Ready before stopping the server (R5.6).
 * Longer than the Start_Command's default (`START_TIMEOUT_MS`, 60 s): the first
 * launch after an install can take over a minute while antivirus scans the
 * freshly installed server files. `main.ts` passes it to the supervisor.
 */
export const DESKTOP_START_TIMEOUT_MS = 120_000

export interface PortApi {
  isPortFree(port: number): Promise<boolean>
  getFreePort(): Promise<number>
}

export const nodePortApi: PortApi = {
  isPortFree: (port) => isPortFree(port, LOOPBACK_HOST),
  getFreePort: () => getFreePort(LOOPBACK_HOST),
}

/** The Preferred_Port when free (R5.3), else an OS-chosen free port (R5.4). */
export async function chooseServerPort(ports: PortApi, preferred: number = PREFERRED_PORT): Promise<number> {
  return (await ports.isPortFree(preferred)) ? preferred : ports.getFreePort()
}

export function serverOriginFor(port: number): string {
  return `http://${LOOPBACK_HOST}:${port}`
}

export type StartOutcome =
  | { ok: true; origin: string; snapshot: SupervisorSnapshot }
  /** `snapshot.phase` is `failed`, or `stopped` when a stop was requested during startup. */
  | { ok: false; snapshot: SupervisorSnapshot; tail: string[] }

export type UnexpectedExitListener = (snapshot: SupervisorSnapshot, tail: string[]) => void

export interface LifecycleOptions {
  supervisor: ServerSupervisor
  /** Bundled_Node (or `node` in development). */
  nodePath: string
  /** `<serverDir>/desktop-entry.cjs`. */
  serverEntry: string
  serverDir: string
  /** The Desktop_Shell's own environment. */
  env: Env
  ports?: PortApi
  preferredPort?: number
  /** Receives every chunk of Server_Process output (the Server_Log). */
  onOutput?: (stream: OutputStream, chunk: string) => void
  /** Receives one line per lifecycle step (also for the Server_Log). */
  note?: (message: string) => void
}

/** One-sentence explanation of a failed snapshot, for dialogs and the Startup_Error_Window. */
export function describeFailure(snapshot: SupervisorSnapshot): string {
  const code = snapshot.exitCode === null ? '' : ` (exit code ${snapshot.exitCode})`
  switch (snapshot.failure) {
    case 'timeout':
      return `The OpenDeployer server did not finish starting within ${DESKTOP_START_TIMEOUT_MS / 1000} seconds.`
    case 'startup-exit':
      return `The OpenDeployer server stopped while starting${code}.`
    case 'unexpected-exit':
      return `The OpenDeployer server stopped unexpectedly${code}.`
    default:
      return 'The OpenDeployer server is not running.'
  }
}

export interface ServerLifecycle {
  /** Starts a Server_Process (a new one after a failure or stop) and waits for Ready or failure. */
  start(): Promise<StartOutcome>
  /** Stops the Server_Process gracefully, forcing after 10 s. Safe to call in any state. */
  stop(): Promise<SupervisorSnapshot>
  /** Server_Origin while Ready, else null. */
  origin(): string | null
  getState(): SupervisorSnapshot
  /** Called when the server exits while Ready and no stop was requested (R7.5). */
  onUnexpectedExit(listener: UnexpectedExitListener): () => void
}

export function createServerLifecycle(options: LifecycleOptions): ServerLifecycle {
  const { supervisor, nodePath, serverEntry, serverDir, env } = options
  const ports = options.ports ?? nodePortApi
  const preferred = options.preferredPort ?? PREFERRED_PORT
  const note = options.note ?? (() => undefined)
  const unexpectedListeners = new Set<UnexpectedExitListener>()
  let stopRequested = false

  if (options.onOutput) supervisor.onOutput(options.onOutput)

  supervisor.subscribe((snapshot) => {
    if (snapshot.phase === 'ready') note(`Server_Process ${snapshot.pid ?? '?'} is ready at ${snapshot.origin}.`)
    if (snapshot.phase === 'stopped') note(`Server_Process stopped (exit code ${snapshot.exitCode ?? 'none'}).`)
    if (snapshot.phase === 'failed') {
      note(`Server_Process failed: ${snapshot.failure ?? 'unknown'} (exit code ${snapshot.exitCode ?? 'none'}).`)
      if (snapshot.failure === 'unexpected-exit') {
        const tail = supervisor.recentOutput('stderr')
        for (const listener of [...unexpectedListeners]) listener(snapshot, tail)
      }
    }
  })

  async function attempt(port: number): Promise<SupervisorSnapshot> {
    const origin = serverOriginFor(port)
    note(`Starting Server_Process: ${nodePath} ${serverEntry} on ${origin}.`)
    return supervisor.start({
      command: nodePath,
      args: [serverEntry],
      cwd: serverDir,
      env: buildChildEnv(env, port),
      port,
      origin,
      ipc: true,
    })
  }

  return {
    async start() {
      stopRequested = false
      const port = await chooseServerPort(ports, preferred)
      // Quit was requested while the port was being chosen: start nothing.
      if (stopRequested) return { ok: false, snapshot: supervisor.getState(), tail: [] }
      let snapshot = await attempt(port)
      if (
        !stopRequested &&
        snapshot.phase === 'failed' &&
        snapshot.failure === 'startup-exit' &&
        supervisor.portInUse()
      ) {
        note('The port was taken during startup; retrying on a port chosen by the operating system.')
        const retryPort = await ports.getFreePort()
        if (!stopRequested) snapshot = await attempt(retryPort)
      }
      if (snapshot.phase === 'ready' && snapshot.origin !== null) {
        return { ok: true, origin: snapshot.origin, snapshot }
      }
      return { ok: false, snapshot, tail: supervisor.recentOutput('stderr') }
    },
    stop() {
      stopRequested = true
      return supervisor.stop()
    },
    origin() {
      const state = supervisor.getState()
      return state.phase === 'ready' ? state.origin : null
    },
    getState: () => supervisor.getState(),
    onUnexpectedExit(listener) {
      unexpectedListeners.add(listener)
      return () => unexpectedListeners.delete(listener)
    },
  }
}
