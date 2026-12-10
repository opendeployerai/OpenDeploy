/**
 * Pure lifecycle state machine for the Server_Process (design section 4).
 *
 * Shared by the Start_Command and the Desktop_Shell. The adapter in
 * `supervisor.ts` (task 7.2) feeds it events from the real child process,
 * the readiness poller, the start timer, and the shell (stop / retry), then
 * acts on the resulting phase:
 *
 * - `starting`: spawn requested; waiting for Ready (R5.5) or the start timeout (R5.6).
 * - `ready`: Server_Origin is serving; show the App_Window / print the origin (R5.5).
 * - `stopping`: a graceful shutdown is in progress; the adapter requests it and
 *   force-kills after 10 s (R8.2-8.4). Entered on a stop request or a start timeout.
 * - `stopped`: the process exited after a requested stop. Terminal.
 * - `failed`: the process is gone and the shell should show the
 *   Startup_Error_Window. `failure` says why (R5.6, R7.1, R7.5). Terminal.
 *
 * From either terminal phase, `restart` begins a new attempt (R7.3 Retry).
 *
 * The reducer is total: an event that does not apply to the current phase
 * returns the same state object unchanged, so callers can detect ignored
 * events with `===`.
 */

export type SupervisorState = 'starting' | 'ready' | 'stopping' | 'stopped' | 'failed'

export type SupervisorFailure =
  /** The process exited before it was Ready (R7.1). */
  | 'startup-exit'
  /** The process was not Ready within the start timeout and was stopped (R5.6). */
  | 'timeout'
  /** The process exited while Ready and the shell did not request it (R7.5). */
  | 'unexpected-exit'

export type SupervisorEvent =
  | { kind: 'spawned'; pid: number }
  | { kind: 'ready'; origin: string }
  | { kind: 'exit'; code: number | null; requested: boolean }
  | { kind: 'timeout' }
  /** The shell asks to stop the process (quit, window closed, signal) (R8.2). */
  | { kind: 'stop' }
  /** The shell asks for a new Server_Process after a stop or failure (R7.3). */
  | { kind: 'restart' }

export interface SupervisorSnapshot {
  readonly phase: SupervisorState
  /** Pid of the current process, once spawned. */
  readonly pid: number | null
  /** Server_Origin, once Ready. */
  readonly origin: string | null
  /** Exit code of the last process exit in this attempt (null if signalled or not exited). */
  readonly exitCode: number | null
  /**
   * Why the attempt failed. Set in `failed`; also set in `stopping` when the
   * stop was caused by a timeout, so the following exit lands in `failed`.
   */
  readonly failure: SupervisorFailure | null
  /** 1 for the first start, incremented on each restart. */
  readonly attempt: number
}

export function initialSupervisorState(attempt = 1): SupervisorSnapshot {
  return { phase: 'starting', pid: null, origin: null, exitCode: null, failure: null, attempt }
}

export function isTerminal(state: SupervisorSnapshot): boolean {
  return state.phase === 'stopped' || state.phase === 'failed'
}

export function reduce(state: SupervisorSnapshot, event: SupervisorEvent): SupervisorSnapshot {
  switch (state.phase) {
    case 'starting':
      switch (event.kind) {
        case 'spawned':
          return { ...state, pid: event.pid }
        case 'ready':
          return { ...state, phase: 'ready', origin: event.origin }
        case 'exit':
          return event.requested
            ? { ...state, phase: 'stopped', exitCode: event.code }
            : { ...state, phase: 'failed', exitCode: event.code, failure: 'startup-exit' }
        case 'timeout':
          return { ...state, phase: 'stopping', failure: 'timeout' }
        case 'stop':
          return { ...state, phase: 'stopping' }
        default:
          return state
      }

    case 'ready':
      switch (event.kind) {
        case 'exit':
          return event.requested
            ? { ...state, phase: 'stopped', exitCode: event.code }
            : { ...state, phase: 'failed', exitCode: event.code, failure: 'unexpected-exit' }
        case 'stop':
          return { ...state, phase: 'stopping' }
        default:
          return state
      }

    case 'stopping':
      switch (event.kind) {
        // A spawn that completes after the stop request still has to be killed.
        case 'spawned':
          return state.pid === null ? { ...state, pid: event.pid } : state
        case 'exit':
          return state.failure !== null
            ? { ...state, phase: 'failed', exitCode: event.code }
            : { ...state, phase: 'stopped', exitCode: event.code }
        default:
          return state
      }

    case 'stopped':
    case 'failed':
      return event.kind === 'restart' ? initialSupervisorState(state.attempt + 1) : state
  }
}
