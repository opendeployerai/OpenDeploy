/**
 * Project_Lock (R14.11): one holder per Local_Project at a time. Every Git
 * action and every Pipeline_Run step takes it; a second caller gets a
 * `project_busy` result naming the operation that holds it.
 *
 * This implementation is in-process and kept on globalThis so Next.js dev
 * reloads share one lock table. The interface is async so the MCP spec can
 * swap in the database-backed lock (with a 60 s expiry) without changing
 * callers.
 */

/** Who holds a project's lock. */
export interface ProjectLockHolder {
  /** Short description of the holding operation, e.g. `git.commit` or `promotion P0001`. */
  operation: string
  /** ISO-8601 time the lock was taken. */
  since: string
}

/** Returned when the lock is already held by another operation. */
export interface ProjectBusy {
  ok: false
  reason: 'project_busy'
  projectId: string
  heldBy: ProjectLockHolder
}

/** A held lock. `release` is idempotent and only frees this holder's lock. */
export interface ProjectLockHandle {
  ok: true
  projectId: string
  operation: string
  release(): Promise<void>
}

export type AcquireResult = ProjectLockHandle | ProjectBusy

export type WithLockResult<T> = { ok: true; value: T } | ProjectBusy

export interface ProjectLock {
  /** Takes the lock, or reports who holds it. Never waits. */
  acquire(projectId: string, operation: string): Promise<AcquireResult>
  /** The current holder, or null when the project is free. */
  holder(projectId: string): Promise<ProjectLockHolder | null>
  /**
   * Runs `fn` while holding the lock and always releases it afterwards, even
   * when `fn` throws (the error is rethrown).
   */
  withLock<T>(projectId: string, operation: string, fn: () => Promise<T> | T): Promise<WithLockResult<T>>
}

interface Entry {
  token: symbol
  holder: ProjectLockHolder
}

export interface ProjectLockDeps {
  /** Lock table; defaults to a fresh map. */
  table?: Map<string, Entry>
  now?: () => Date
}

/** Creates an in-process Project_Lock. */
export function createInProcessProjectLock(deps: ProjectLockDeps = {}): ProjectLock {
  const table = deps.table ?? new Map<string, Entry>()
  const now = deps.now ?? (() => new Date())

  async function acquire(projectId: string, operation: string): Promise<AcquireResult> {
    const current = table.get(projectId)
    if (current) {
      return { ok: false, reason: 'project_busy', projectId, heldBy: { ...current.holder } }
    }
    const token = Symbol(operation)
    table.set(projectId, { token, holder: { operation, since: now().toISOString() } })
    let released = false
    return {
      ok: true,
      projectId,
      operation,
      async release() {
        if (released) return
        released = true
        // Only free the entry this handle created; a later holder is untouched.
        if (table.get(projectId)?.token === token) table.delete(projectId)
      },
    }
  }

  return {
    acquire,

    async holder(projectId) {
      const current = table.get(projectId)
      return current ? { ...current.holder } : null
    },

    async withLock(projectId, operation, fn) {
      const handle = await acquire(projectId, operation)
      if (!handle.ok) return handle
      try {
        return { ok: true, value: await fn() }
      } finally {
        await handle.release()
      }
    },
  }
}

/** User-facing message for a `project_busy` result. */
export function describeProjectBusy(busy: ProjectBusy): string {
  return `This project is busy: ${busy.heldBy.operation} is in progress.`
}

const LOCK_KEY = Symbol.for('opendeploy.projectLock')
type LockHolder = { [LOCK_KEY]?: ProjectLock }
const globalHolder = globalThis as LockHolder

/** The process-wide Project_Lock. Kept on globalThis so dev reloads share one lock table. */
export function getProjectLock(): ProjectLock {
  globalHolder[LOCK_KEY] ??= createInProcessProjectLock()
  return globalHolder[LOCK_KEY]
}
