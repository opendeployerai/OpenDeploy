/**
 * Process-wide tracking of the Salesforce_CLI and Git processes this server
 * started, so that every one of them is stopped when the Server_Process shuts
 * down (R8.7).
 *
 * - `killTree` is the shared process-tree kill used on timeouts by the
 *   CLI_Runner and the Git runner: taskkill /T /F on Windows, SIGKILL to the
 *   process group elsewhere (children are spawned detached on POSIX).
 * - `trackChild` registers a spawned child and unregisters it when it exits.
 *   The first registration installs a `process.on('exit')` hook that kills
 *   every still-live child synchronously, which covers normal exit, signal
 *   handlers that call `process.exit`, and the parent-loss self-exit (R8.5).
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { createChildRegistry } from './child-registry'

/** Asynchronous tree kill; `fallback` runs when the tree kill cannot be done. */
export function killTree(pid: number | undefined, fallback: () => void): void {
  if (pid === undefined) {
    fallback()
    return
  }
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
      shell: false,
      windowsHide: true,
      stdio: 'ignore',
    })
    killer.on('error', fallback)
    killer.on('exit', (code) => {
      if (code !== 0) fallback()
    })
    return
  }
  try {
    process.kill(-pid, 'SIGKILL') // the child leads its own process group (detached)
  } catch {
    fallback()
  }
}

/** Synchronous tree kill, usable from a `process.on('exit')` handler. */
export function killTreeSync(pid: number): void {
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      shell: false,
      windowsHide: true,
      stdio: 'ignore',
      timeout: 5_000,
    })
    return
  }
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // Already gone.
    }
  }
}

/** Children of this Server_Process that are still running. */
export const serverChildren = createChildRegistry(killTreeSync)

let exitHookInstalled = false

function installExitHook(): void {
  if (exitHookInstalled) return
  exitHookInstalled = true
  process.on('exit', () => {
    serverChildren.killAll()
  })
}

/** Registers a freshly spawned child until it exits or fails to start. */
export function trackChild(child: ChildProcess): void {
  const pid = child.pid
  if (pid === undefined) return // spawn failed; 'error' follows and nothing runs
  installExitHook()
  serverChildren.register(pid)
  child.once('exit', () => serverChildren.unregister(pid))
}

/** Stops every live child now (for explicit shutdown paths). Returns the targeted pids. */
export function stopAllServerChildren(): number[] {
  return serverChildren.killAll()
}
