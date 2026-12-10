/**
 * Child registry (R8.7): the set of child process ids the Server_Process
 * started and has not yet seen exit. `killAll` targets exactly these.
 *
 * Pure apart from the injected `kill`, so it is testable without real processes.
 * The process-wide instance used by the CLI_Runner and Git runner lives in
 * `server-children.ts`.
 */

export type ChildRegistry = {
  register(pid: number): void
  unregister(pid: number): void
  /** Live pids in registration order. */
  liveChildren(): number[]
  /** Calls `kill` once for every live pid and returns those pids. Does not unregister them. */
  killAll(): number[]
}

export function createChildRegistry(kill: (pid: number) => void): ChildRegistry {
  const live = new Set<number>()
  return {
    register(pid) {
      if (Number.isInteger(pid) && pid > 0) live.add(pid)
    },
    unregister(pid) {
      live.delete(pid)
    },
    liveChildren() {
      return [...live]
    },
    killAll() {
      const targets = [...live]
      for (const pid of targets) {
        try {
          kill(pid)
        } catch {
          // A child that already exited cannot be killed; keep going for the rest.
        }
      }
      return targets
    },
  }
}
